-- 0068_delivery_preference_and_rider_statements.sql
-- Two small delivery additions. Re-runnable.
--
-- 1. store_delivery_preferences: a shop's saved choice of who delivers.
--      ask   (also: no row) the shop decides on each order, as before;
--      cpse  CPSE delivery is asked for by itself when the shop starts
--            preparing an order;
--      own   the shop delivers; CPSE delivery stays available on each order.
--    Only a default: every order can still go either way.
--
-- 2. The weekly rider payout cycle. A week runs Monday to Sunday, India time.
--      rider_statements()       one line per rider for a period (admin)
--      rider_statement_weeks()  one rider's recent weeks (rider app)
--      record_rider_payout(…, p_before, p_expected_paise)
--                               settles only the lines from before a moment,
--                               and only if they still add up to the amount
--                               the admin has just transferred.
--    A line belongs to the week it was written in: a Sunday delivery recorded
--    after midnight, and a later correction, count in the next week.
--    rider_earnings stays the only record of what is owed.

-- ── 1. Who delivers by default ──────────────────────────────────────────────
create table if not exists public.store_delivery_preferences (
  store_id    uuid primary key references public.stores (id) on delete cascade,
  preference  text not null default 'ask',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint store_delivery_preferences_known check (preference in ('ask', 'cpse', 'own'))
);

drop trigger if exists store_delivery_preferences_set_updated_at on public.store_delivery_preferences;
create trigger store_delivery_preferences_set_updated_at before update on public.store_delivery_preferences
  for each row execute function public.set_updated_at();

-- Written only by the server (RLS on, no policies).
alter table public.store_delivery_preferences enable row level security;

-- ── 2. Weekly statements ────────────────────────────────────────────────────

set lock_timeout = '5s';
-- What is still owed is read for every rider, every time the page opens.
create index if not exists rider_earnings_unpaid_time_idx
  on public.rider_earnings (rider_id, created_at) where payout_id is null;
create index if not exists rider_earnings_time_idx on public.rider_earnings (created_at);
reset lock_timeout;

-- Riders with pay in [p_from, p_to), or still owed something from before p_to.
--   total_paise    earned in the period (paid or not)
--   carried_paise  not paid yet, from before the period
--   due_paise      everything not paid yet from before p_to: what to transfer
create or replace function public.rider_statements(
  p_from timestamptz, p_to timestamptz, p_rider_id uuid, p_limit integer, p_offset integer
)
returns table (
  rider_id uuid, full_name text, phone text,
  trips bigint, trips_paise bigint, bonus_paise bigint, other_paise bigint,
  total_paise bigint, carried_paise bigint, due_paise bigint,
  rider_count bigint, all_total_paise bigint, all_due_paise bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with lines as (
    select e.rider_id, e.kind, e.amount_paise, e.payout_id, e.created_at >= p_from as in_period
      from public.rider_earnings e
     where e.created_at < p_to
       and (e.created_at >= p_from or e.payout_id is null)
       and (p_rider_id is null or e.rider_id = p_rider_id)
  ), sums as (
    select l.rider_id,
           count(*) filter (where in_period and kind = 'delivery') as trips,
           coalesce(sum(amount_paise) filter (where in_period and kind = 'delivery'), 0)::bigint as trips_paise,
           coalesce(sum(amount_paise) filter (where in_period and kind in ('peak_bonus', 'target_bonus')), 0)::bigint as bonus_paise,
           coalesce(sum(amount_paise) filter (where in_period and kind not in ('delivery', 'peak_bonus', 'target_bonus')), 0)::bigint as other_paise,
           coalesce(sum(amount_paise) filter (where in_period), 0)::bigint as total_paise,
           coalesce(sum(amount_paise) filter (where not in_period), 0)::bigint as carried_paise,
           coalesce(sum(amount_paise) filter (where payout_id is null), 0)::bigint as due_paise
      from lines l group by l.rider_id
  )
  select s.rider_id, r.full_name, r.phone,
         s.trips, s.trips_paise, s.bonus_paise, s.other_paise, s.total_paise, s.carried_paise, s.due_paise,
         count(*) over (),
         (sum(s.total_paise) over ())::bigint,
         -- A rider who owes money back does not lower what the others are due.
         (sum(greatest(s.due_paise, 0)) over ())::bigint
    from sums s join public.riders r on r.id = s.rider_id
   order by s.due_paise desc, r.full_name, s.rider_id
   limit p_limit offset p_offset;
$$;

revoke all on function public.rider_statements(timestamptz, timestamptz, uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.rider_statements(timestamptz, timestamptz, uuid, integer, integer) to service_role;

-- One rider's most recent weeks that had any pay, newest first.
create or replace function public.rider_statement_weeks(p_rider_id uuid, p_limit integer)
returns table (
  week_start date, trips bigint, trips_paise bigint, bonus_paise bigint, other_paise bigint,
  total_paise bigint, unpaid_paise bigint
)
language sql
stable
security definer
set search_path = public
as $$
  select date_trunc('week', e.created_at at time zone 'Asia/Kolkata')::date as week_start,
         count(*) filter (where kind = 'delivery'),
         coalesce(sum(amount_paise) filter (where kind = 'delivery'), 0)::bigint,
         coalesce(sum(amount_paise) filter (where kind in ('peak_bonus', 'target_bonus')), 0)::bigint,
         coalesce(sum(amount_paise) filter (where kind not in ('delivery', 'peak_bonus', 'target_bonus')), 0)::bigint,
         sum(amount_paise)::bigint,
         coalesce(sum(amount_paise) filter (where payout_id is null), 0)::bigint
    from public.rider_earnings e
   where e.rider_id = p_rider_id
   group by 1
   order by 1 desc
   limit p_limit;
$$;

revoke all on function public.rider_statement_weeks(uuid, integer) from public, anon, authenticated;
grant execute on function public.rider_statement_weeks(uuid, integer) to service_role;

-- record_rider_payout (0059) settles everything owed at this moment. This
-- second form settles a statement: lines from before p_before only, and only
-- when they add up to p_expected_paise, so a line that arrived after the admin
-- read the amount can never be marked paid without having been transferred.
-- Same row lock, same one-reference-once rule.
--   -> not_found | duplicate_reference | nothing_owed | amount_changed | <payout id>
create or replace function public.record_rider_payout(
  p_rider_id uuid, p_reference text, p_note text, p_recorded_by uuid, p_before timestamptz, p_expected_paise bigint
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids     uuid[];
  v_amount  bigint;
  v_payout  uuid;
  v_linked  integer;
begin
  if p_before is null or p_expected_paise is null then
    raise exception 'A statement payout needs its end and its amount.' using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from public.riders where id = p_rider_id for update;
  if not found then return 'not_found'; end if;

  if exists (select 1 from public.rider_payouts where rider_id = p_rider_id and reference = p_reference) then
    return 'duplicate_reference';
  end if;

  select array_agg(id), coalesce(sum(amount_paise), 0) into v_ids, v_amount
    from public.rider_earnings
   where rider_id = p_rider_id and payout_id is null and created_at < p_before;
  if v_ids is null or v_amount <= 0 then return 'nothing_owed'; end if;
  if v_amount <> p_expected_paise then return 'amount_changed'; end if;

  insert into public.rider_payouts (rider_id, amount_paise, earnings_count, reference, note, recorded_by)
  values (p_rider_id, v_amount, cardinality(v_ids), p_reference, p_note, p_recorded_by)
  returning id into v_payout;

  update public.rider_earnings set payout_id = v_payout where id = any (v_ids) and payout_id is null;
  get diagnostics v_linked = row_count;
  if v_linked <> cardinality(v_ids) then
    raise exception 'Payout lines changed while settling.' using errcode = 'serialization_failure';
  end if;
  return v_payout::text;
end;
$$;

revoke all on function public.record_rider_payout(uuid, text, text, uuid, timestamptz, bigint) from public, anon, authenticated;
grant execute on function public.record_rider_payout(uuid, text, text, uuid, timestamptz, bigint) to service_role;
