-- 0059_rider_incentives.sql — rider bonuses, more than one delivery at a time,
-- and pay and payouts written by locked database steps.
--
--   1. delivery_settings.max_active_deliveries: how many deliveries a CPSE
--      rider may carry at once (1–5, default 1: nothing changes until raised).
--   2. rider_incentive_rules: admin-made bonus rules.
--        peak          a fixed bonus for each delivery finished inside a time
--                      window (India time) on chosen days;
--        daily_target  a fixed bonus once a rider finishes N deliveries in a
--                      day (India time).
--      Either can be limited to one delivery zone (by the pickup point) and to
--      dates. Rules are never deleted; pausing stops them.
--   3. rider_earnings grows bonus kinds. Each bonus line keeps its amount, the
--      rule and the rule's name at the time, so editing a rule never changes
--      money already earned. Unique indexes make every line happen once.
--   4. post_rider_earnings(): the one writer of a delivery's pay and bonuses,
--      under the delivery's and the rider's row locks, in one transaction.
--   5. record_rider_payout(): settles every unpaid line for a rider under the
--      rider's row lock; a payment reference is used once per rider.
--   6. accept_delivery_offer() honours the new limit, and a trigger holds it
--      for every other writer (admin assign included) under the rider's lock.
--   7. Corrections are new 'adjustment' lines (signed, with a reason and a
--      key, so one correction is never posted twice).
--
-- Re-runnable. Riders' pay stays apart from the customer's delivery fee.

-- ── 1. How many deliveries at once ──────────────────────────────────────────

alter table public.delivery_settings
  add column if not exists max_active_deliveries smallint not null default 1;

do $$ begin
  alter table public.delivery_settings
    add constraint delivery_settings_max_active check (max_active_deliveries between 1 and 5);
exception when duplicate_object then null; end $$;

-- ── 2. Bonus rules ──────────────────────────────────────────────────────────

create table if not exists public.rider_incentive_rules (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null,
  kind               text not null,
  amount_paise       integer not null,
  -- 0 = Sunday … 6 = Saturday, India time.
  days_of_week       smallint[] not null default '{0,1,2,3,4,5,6}',
  start_time         time,
  end_time           time,
  target_deliveries  integer,
  zone_id            uuid references public.delivery_zones (id) on delete restrict,
  starts_on          date not null default ((now() at time zone 'Asia/Kolkata')::date),
  ends_on            date,
  is_active          boolean not null default true,
  created_by         uuid,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint rider_incentive_rules_name check (char_length(btrim(name)) between 2 and 80),
  constraint rider_incentive_rules_kind check (kind in ('peak', 'daily_target')),
  constraint rider_incentive_rules_amount check (amount_paise between 1 and 100000),
  constraint rider_incentive_rules_days check (
    cardinality(days_of_week) between 1 and 7 and days_of_week <@ array[0, 1, 2, 3, 4, 5, 6]::smallint[]
  ),
  -- A peak window is within one day (no overnight windows); a target has no window.
  constraint rider_incentive_rules_shape check (
    (kind = 'peak' and start_time is not null and end_time is not null and end_time > start_time and target_deliveries is null)
    or (kind = 'daily_target' and start_time is null and end_time is null and target_deliveries between 1 and 100)
  ),
  constraint rider_incentive_rules_dates check (ends_on is null or ends_on >= starts_on)
);

create index if not exists rider_incentive_rules_zone_idx on public.rider_incentive_rules (zone_id);
create index if not exists rider_incentive_rules_live_idx on public.rider_incentive_rules (kind) where is_active;

drop trigger if exists rider_incentive_rules_set_updated_at on public.rider_incentive_rules;
create trigger rider_incentive_rules_set_updated_at before update on public.rider_incentive_rules
  for each row execute function public.set_updated_at();
alter table public.rider_incentive_rules enable row level security;

-- ── 3. Bonus lines in the earnings ledger ───────────────────────────────────

alter table public.rider_earnings
  add column if not exists incentive_rule_id uuid references public.rider_incentive_rules (id) on delete restrict,
  add column if not exists earned_on date,
  add column if not exists note text,
  add column if not exists adjustment_key text,
  add column if not exists created_by uuid;

-- An adjustment belongs to a rider, not to one delivery.
alter table public.rider_earnings alter column request_id drop not null;

alter table public.rider_earnings drop constraint if exists rider_earnings_kind;
alter table public.rider_earnings add constraint rider_earnings_kind
  check (kind in ('delivery', 'cancellation', 'peak_bonus', 'target_bonus', 'adjustment'));

-- Pay and bonuses are never negative; a correction is a signed adjustment with a reason.
alter table public.rider_earnings drop constraint if exists rider_earnings_amount;
alter table public.rider_earnings add constraint rider_earnings_amount check (
  (kind = 'adjustment' and amount_paise <> 0 and amount_paise between -10000000 and 10000000)
  or (kind <> 'adjustment' and amount_paise >= 0)
);

do $$ begin
  alter table public.rider_earnings add constraint rider_earnings_adjustment_shape check (
    (kind = 'adjustment') = (adjustment_key is not null)
    and (kind <> 'adjustment' or (char_length(btrim(coalesce(note, ''))) between 3 and 300 and request_id is null))
    and (kind = 'adjustment' or request_id is not null)
  );
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.rider_earnings add constraint rider_earnings_bonus_shape check (
    (kind in ('peak_bonus', 'target_bonus')) = (incentive_rule_id is not null and earned_on is not null)
  );
exception when duplicate_object then null; end $$;

-- Delivery and cancellation pay once per delivery (as before), each peak rule
-- once per delivery, each target rule once per rider per day.
create unique index if not exists rider_earnings_pay_once on public.rider_earnings (request_id, kind)
  where kind in ('delivery', 'cancellation');
drop index if exists public.rider_earnings_once;
create unique index if not exists rider_earnings_peak_once on public.rider_earnings (request_id, incentive_rule_id)
  where kind = 'peak_bonus';
create unique index if not exists rider_earnings_target_once on public.rider_earnings (rider_id, incentive_rule_id, earned_on)
  where kind = 'target_bonus';
create index if not exists rider_earnings_rule_idx on public.rider_earnings (incentive_rule_id);
create unique index if not exists rider_earnings_adjustment_once on public.rider_earnings (rider_id, adjustment_key)
  where kind = 'adjustment';

-- Ledger: lines are never edited except to link them to a payout once, and never deleted.
create or replace function public.rider_earnings_append_only()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Rider earnings are never deleted.' using errcode = 'check_violation';
  end if;
  if old.payout_id is not null
     or new.payout_id is null
     or (to_jsonb(new) - 'payout_id') is distinct from (to_jsonb(old) - 'payout_id') then
    raise exception 'Rider earnings are never changed; only an unpaid line can be linked to a payout.' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.rider_earnings_append_only() from public, anon, authenticated;

drop trigger if exists rider_earnings_append_only on public.rider_earnings;
create trigger rider_earnings_append_only before update or delete on public.rider_earnings
  for each row execute function public.rider_earnings_append_only();

-- A recorded payout is history too.
create or replace function public.rider_payouts_append_only()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'Rider payouts are never changed or deleted.' using errcode = 'check_violation';
end;
$$;
revoke all on function public.rider_payouts_append_only() from public, anon, authenticated;

drop trigger if exists rider_payouts_append_only on public.rider_payouts;
create trigger rider_payouts_append_only before update or delete on public.rider_payouts
  for each row execute function public.rider_payouts_append_only();

-- ── 4. The one writer of a delivery's pay ───────────────────────────────────

-- Is a point inside a zone's circle? (Haversine, km.)
create or replace function public.delivery_point_in_zone(p_lat numeric, p_lng numeric, p_zone_id uuid)
returns boolean
language sql
stable
set search_path = public
as $$
  select coalesce((
    select 2 * 6371 * asin(least(1, sqrt(
             power(sin(radians((p_lat - z.centre_lat) / 2)), 2)
             + cos(radians(z.centre_lat)) * cos(radians(p_lat)) * power(sin(radians((p_lng - z.centre_lng) / 2)), 2)
           ))) <= z.radius_km
      from public.delivery_zones z
     where z.id = p_zone_id
  ), false)
  and p_lat is not null and p_lng is not null;
$$;
revoke all on function public.delivery_point_in_zone(numeric, numeric, uuid) from public, anon, authenticated;
grant execute on function public.delivery_point_in_zone(numeric, numeric, uuid) to service_role;

-- p_kind 'delivery': the delivery is finished; pay, peak bonuses, target bonuses.
-- p_kind 'cancellation': the cancellation pay only, when the trip was called
-- off while the rider had it and before pickup (cancelled), or the rider
-- could not finish after pickup (failed). Safe to call again: nothing is written twice.
-- Returns how many lines were written.
create or replace function public.post_rider_earnings(p_request_id uuid, p_kind text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request  public.delivery_requests%rowtype;
  v_settings public.delivery_settings%rowtype;
  v_at       timestamp;   -- India time of the delivery
  v_day      date;
  v_dow      smallint;
  v_rule     public.rider_incentive_rules%rowtype;
  v_done     integer;
  v_written  integer := 0;
  v_n        integer;
begin
  if p_kind not in ('delivery', 'cancellation') then
    raise exception 'Unknown pay kind %', p_kind using errcode = 'invalid_parameter_value';
  end if;

  select * into v_request from public.delivery_requests where id = p_request_id for update;
  if not found or v_request.rider_id is null or v_request.provider is distinct from 'own_fleet' then
    return 0;
  end if;
  if (p_kind = 'delivery' and v_request.status <> 'delivered')
     or (p_kind = 'cancellation' and not (
           (v_request.status = 'cancelled' and v_request.picked_up_at is null)
           or (v_request.status = 'failed' and v_request.picked_up_at is not null))) then
    return 0;
  end if;

  -- One rider's lines are written one delivery at a time (daily targets count).
  perform 1 from public.riders where id = v_request.rider_id for update;
  select * into v_settings from public.delivery_settings where id;

  if p_kind = 'cancellation' then
    insert into public.rider_earnings (rider_id, request_id, kind, amount_paise, distance_km)
    values (v_request.rider_id, v_request.id, 'cancellation', v_settings.rider_cancel_paise, v_request.distance_km)
    on conflict do nothing;
    get diagnostics v_n = row_count;
    return v_n;
  end if;

  insert into public.rider_earnings (rider_id, request_id, kind, amount_paise, distance_km)
  values (v_request.rider_id, v_request.id, 'delivery',
          round(v_settings.rider_base_paise + v_settings.rider_per_km_paise * coalesce(v_request.distance_km, 0))::integer,
          v_request.distance_km)
  on conflict do nothing;
  get diagnostics v_n = row_count;
  v_written := v_written + v_n;

  v_at  := coalesce(v_request.delivered_at, now()) at time zone 'Asia/Kolkata';
  v_day := v_at::date;
  v_dow := extract(dow from v_at)::smallint;

  for v_rule in
    select * from public.rider_incentive_rules r
     where r.is_active
       and r.starts_on <= v_day and (r.ends_on is null or r.ends_on >= v_day)
       and v_dow = any (r.days_of_week)
       and (r.zone_id is null or public.delivery_point_in_zone(v_request.pickup_lat, v_request.pickup_lng, r.zone_id))
     order by r.created_at
  loop
    if v_rule.kind = 'peak' then
      if v_at::time >= v_rule.start_time and v_at::time < v_rule.end_time then
        insert into public.rider_earnings (rider_id, request_id, kind, amount_paise, distance_km, incentive_rule_id, earned_on, note)
        values (v_request.rider_id, v_request.id, 'peak_bonus', v_rule.amount_paise, null, v_rule.id, v_day, v_rule.name)
        on conflict do nothing;
        get diagnostics v_n = row_count;
        v_written := v_written + v_n;
      end if;
    else
      -- Deliveries this rider finished that day (India time), in the rule's zone if it has one.
      select count(*) into v_done
        from public.delivery_requests d
       where d.rider_id = v_request.rider_id
         and d.provider = 'own_fleet'
         and d.status = 'delivered'
         and d.delivered_at >= (v_day::timestamp at time zone 'Asia/Kolkata')
         and d.delivered_at <  ((v_day + 1)::timestamp at time zone 'Asia/Kolkata')
         and (v_rule.zone_id is null or public.delivery_point_in_zone(d.pickup_lat, d.pickup_lng, v_rule.zone_id));
      if v_done >= v_rule.target_deliveries then
        insert into public.rider_earnings (rider_id, request_id, kind, amount_paise, distance_km, incentive_rule_id, earned_on, note)
        values (v_request.rider_id, v_request.id, 'target_bonus', v_rule.amount_paise, null, v_rule.id, v_day, v_rule.name)
        on conflict do nothing;
        get diagnostics v_n = row_count;
        v_written := v_written + v_n;
      end if;
    end if;
  end loop;

  return v_written;
end;
$$;
revoke all on function public.post_rider_earnings(uuid, text) from public, anon, authenticated;
grant execute on function public.post_rider_earnings(uuid, text) to service_role;

-- What the repair job should post: finished CPSE deliveries with no pay line,
-- trips owed cancellation pay with none, and every delivery of the last half
-- hour again (bonuses, in case the pay step ran while the API was reloading).
create or replace function public.rider_pay_to_repair(p_since timestamptz, p_limit integer)
returns table (request_id uuid, kind text)
language sql
stable
security definer
set search_path = public
as $$
  select x.id, x.kind from (
    select d.id, 'delivery'::text as kind, d.delivered_at as at
      from public.delivery_requests d
     where d.provider = 'own_fleet' and d.status = 'delivered' and d.rider_id is not null
       and d.delivered_at >= p_since
       and (d.delivered_at >= now() - interval '30 minutes'
            or not exists (select 1 from public.rider_earnings e where e.request_id = d.id and e.kind = 'delivery'))
    union all
    select d.id, 'cancellation'::text, coalesce(d.cancelled_at, d.failed_at, d.updated_at)
      from public.delivery_requests d
     where d.provider = 'own_fleet' and d.rider_id is not null
       and ((d.status = 'cancelled' and d.picked_up_at is null) or (d.status = 'failed' and d.picked_up_at is not null))
       and coalesce(d.cancelled_at, d.failed_at, d.updated_at) >= p_since
       and not exists (select 1 from public.rider_earnings e where e.request_id = d.id and e.kind = 'cancellation')
  ) x
  order by x.at
  limit p_limit;
$$;
revoke all on function public.rider_pay_to_repair(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.rider_pay_to_repair(timestamptz, integer) to service_role;

-- The limit holds for every writer: whoever gives a rider a delivery waits
-- for the rider's lock and counts again (lock order: request, then rider).
create or replace function public.enforce_rider_delivery_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_limit integer;
  v_busy  integer;
begin
  if new.rider_id is null or new.status not in ('assigned', 'picked_up', 'in_transit') then return new; end if;
  if tg_op = 'UPDATE' and old.rider_id is not distinct from new.rider_id
     and old.status in ('assigned', 'picked_up', 'in_transit') then return new; end if;
  perform 1 from public.riders where id = new.rider_id for update;
  select coalesce(max_active_deliveries, 1) into v_limit from public.delivery_settings where id;
  select count(*) into v_busy from public.delivery_requests
   where rider_id = new.rider_id and id <> new.id and status in ('assigned', 'picked_up', 'in_transit');
  if v_busy >= coalesce(v_limit, 1) then
    raise exception 'This rider is carrying as many deliveries as allowed.' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.enforce_rider_delivery_limit() from public, anon, authenticated;

drop trigger if exists delivery_requests_rider_limit on public.delivery_requests;
create trigger delivery_requests_rider_limit before insert or update of rider_id, status on public.delivery_requests
  for each row execute function public.enforce_rider_delivery_limit();

-- A correction: a new signed line with a reason. The key makes a retry harmless.
-- Returns 'not_found', 'duplicate' (already posted with this key) or the line id.
create or replace function public.post_rider_adjustment(p_rider_id uuid, p_amount_paise integer, p_note text, p_key text, p_created_by uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  perform 1 from public.riders where id = p_rider_id for update;
  if not found then return 'not_found'; end if;
  insert into public.rider_earnings (rider_id, request_id, kind, amount_paise, note, adjustment_key, created_by)
  values (p_rider_id, null, 'adjustment', p_amount_paise, btrim(p_note), p_key, p_created_by)
  on conflict do nothing
  returning id into v_id;
  if v_id is null then return 'duplicate'; end if;
  return v_id::text;
end;
$$;
revoke all on function public.post_rider_adjustment(uuid, integer, text, text, uuid) from public, anon, authenticated;
grant execute on function public.post_rider_adjustment(uuid, integer, text, text, uuid) to service_role;

-- ── 5. Payouts ──────────────────────────────────────────────────────────────

-- One reference per rider, when the existing rows allow it (the function
-- below checks under the lock either way). Before applying, check:
--   select rider_id, reference, count(*) from rider_payouts group by 1, 2 having count(*) > 1;
do $$ begin
  if not exists (
    select 1 from public.rider_payouts group by rider_id, reference having count(*) > 1
  ) then
    create unique index if not exists rider_payouts_reference_once on public.rider_payouts (rider_id, reference);
  else
    raise notice 'rider_payouts has repeated references; rider_payouts_reference_once was not created.';
  end if;
end $$;

-- Returns 'not_found', 'nothing_owed' (nothing unpaid, or corrections leave
-- nothing owed), 'duplicate_reference', or the payout id.
create or replace function public.record_rider_payout(p_rider_id uuid, p_reference text, p_note text, p_recorded_by uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_amount  bigint;
  v_count   integer;
  v_payout  uuid;
  v_linked  integer;
begin
  perform 1 from public.riders where id = p_rider_id for update;
  if not found then return 'not_found'; end if;

  if exists (select 1 from public.rider_payouts where rider_id = p_rider_id and reference = p_reference) then
    return 'duplicate_reference';
  end if;

  select coalesce(sum(amount_paise), 0), count(*) into v_amount, v_count
    from public.rider_earnings where rider_id = p_rider_id and payout_id is null;
  if v_count = 0 or v_amount <= 0 then return 'nothing_owed'; end if;

  insert into public.rider_payouts (rider_id, amount_paise, earnings_count, reference, note, recorded_by)
  values (p_rider_id, v_amount, v_count, p_reference, p_note, p_recorded_by)
  returning id into v_payout;

  update public.rider_earnings set payout_id = v_payout where rider_id = p_rider_id and payout_id is null;
  get diagnostics v_linked = row_count;
  if v_linked <> v_count then
    raise exception 'Payout lines changed while settling.' using errcode = 'serialization_failure';
  end if;
  return v_payout::text;
end;
$$;
revoke all on function public.record_rider_payout(uuid, text, text, uuid) from public, anon, authenticated;
grant execute on function public.record_rider_payout(uuid, text, text, uuid) to service_role;

-- ── 6. Accepting an offer honours the limit ─────────────────────────────────

create or replace function public.accept_delivery_offer(p_assignment_id uuid, p_rider_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assignment public.delivery_assignments%rowtype;
  v_request    public.delivery_requests%rowtype;
  v_rider      public.riders%rowtype;
  v_busy       integer;
  v_limit      integer;
begin
  select * into v_assignment from public.delivery_assignments where id = p_assignment_id;
  if not found or v_assignment.rider_id <> p_rider_id then return 'not_found'; end if;

  select * into v_request from public.delivery_requests where id = v_assignment.request_id for update;
  select * into v_assignment from public.delivery_assignments where id = p_assignment_id for update;

  if v_assignment.status <> 'offered' then return 'not_offered'; end if;
  if v_assignment.expires_at <= now() then
    update public.delivery_assignments set status = 'expired', responded_at = now() where id = p_assignment_id;
    return 'expired';
  end if;
  if v_request.status <> 'searching' then return 'not_searching'; end if;

  select * into v_rider from public.riders where id = p_rider_id for update;
  if v_rider.status <> 'approved' then return 'not_approved'; end if;

  select coalesce(max_active_deliveries, 1) into v_limit from public.delivery_settings where id;
  select count(*) into v_busy from public.delivery_requests
   where rider_id = p_rider_id and status in ('assigned', 'picked_up', 'in_transit');
  if v_busy >= coalesce(v_limit, 1) then return 'busy'; end if;

  update public.delivery_assignments set status = 'accepted', responded_at = now() where id = p_assignment_id;
  update public.delivery_requests
     set status = 'assigned', rider_id = p_rider_id, provider = 'own_fleet', assigned_at = now()
   where id = v_request.id;
  insert into public.delivery_status_history (request_id, from_status, to_status, source, note)
  values (v_request.id, v_request.status, 'assigned', 'rider', 'Rider accepted');
  return 'accepted';
end;
$$;

revoke all on function public.accept_delivery_offer(uuid, uuid) from public, anon, authenticated;
grant execute on function public.accept_delivery_offer(uuid, uuid) to service_role;

-- ── 7. Admin log ────────────────────────────────────────────────────────────

alter table public.admin_actions drop constraint if exists admin_actions_action;
alter table public.admin_actions add constraint admin_actions_action check (action in (
  'store_approved', 'store_rejected', 'store_verification_revoked', 'store_unpublished',
  'account_suspended', 'account_reinstated',
  'admin_added', 'admin_role_changed', 'admin_removed',
  'reward_settings_changed', 'reward_coins_credited', 'reward_coins_debited',
  'reward_redemption_suspended', 'reward_redemption_reinstated',
  'voucher_brand_changed', 'voucher_catalogue_synced', 'voucher_order_resolved',
  'delivery_settings_changed', 'delivery_provider_changed', 'delivery_zone_changed',
  'delivery_assigned', 'delivery_cancelled',
  'rider_approved', 'rider_rejected', 'rider_suspended', 'rider_reinstated', 'rider_payout_recorded',
  'platform_coupon_created', 'platform_coupon_changed', 'referral_rejected',
  'google_settings_changed',
  'rider_incentive_created', 'rider_incentive_changed', 'rider_earning_adjusted'
));
