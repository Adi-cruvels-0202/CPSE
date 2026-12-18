-- 0061_coupon_campaigns.sql
-- Coupon (discount) campaigns with a rupee budget (spec §3.8, part 2).
--
-- A campaign groups coupons under one budget in paise: the discount plus any
-- waived delivery of every order that uses one of its coupons. CPSE campaigns
-- group CPSE coupons (CPSE pays); a shop's campaign groups its own coupons
-- (the discount comes off its own orders, so it pays directly).
--
-- The check is where a coupon use is recorded: a BEFORE INSERT trigger on
-- coupon_redemptions (create_order inserts it, under the coupon's lock) locks
-- the campaign, stamps the use with it, and refuses the order if the campaign
-- is off, outside its dates, or this use would go past the budget
-- ('COUPON_INVALID:budget_used'). Never half a discount: the customer was
-- quoted an exact price. Spent is worked out from the uses still applied, so a
-- cancelled order (its use reversed) gives its amount back by itself.
-- Each campaign keeps spent_paise, changed only by these triggers under the
-- campaign's lock: up when a use is recorded, down when it is reversed. The
-- uses themselves stay the record (coupon_campaign_spent sums them, for
-- checking the figure).
-- Both new objects are written only by the service role (RLS on, no policies).

-- Waits at most 5 seconds for the coupon tables (a checkout may hold them);
-- run it again if it times out.
set lock_timeout = '5s';

create table if not exists public.coupon_campaigns (
  id               uuid primary key default gen_random_uuid(),
  name             text not null,
  -- A shop's campaign (its own coupons). Null = a CPSE campaign (CPSE coupons).
  store_id         uuid references public.stores (id) on delete restrict,
  budget_paise     integer not null,
  spent_paise      integer not null default 0,
  starts_at        timestamptz not null,
  ends_at          timestamptz not null,
  is_active        boolean not null default true,
  created_by_type  text not null,
  created_by       uuid,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint coupon_campaigns_name_len check (char_length(name) between 1 and 80),
  constraint coupon_campaigns_spent check (spent_paise >= 0),
  constraint coupon_campaigns_budget check (budget_paise between 100 and 1000000000),
  constraint coupon_campaigns_window check (ends_at > starts_at and ends_at <= starts_at + interval '366 days'),
  constraint coupon_campaigns_creator check (
    (created_by_type = 'admin' and store_id is null) or (created_by_type = 'merchant' and store_id is not null)
  )
);

create index if not exists coupon_campaigns_store_idx on public.coupon_campaigns (store_id);

-- Its kind (CPSE or shop) never changes once coupons may have joined.
create or replace function public.freeze_coupon_campaign_store()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.store_id is distinct from old.store_id then
    raise exception 'A campaign keeps its shop' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists coupon_campaigns_freeze_store on public.coupon_campaigns;
create trigger coupon_campaigns_freeze_store before update of store_id on public.coupon_campaigns
  for each row execute function public.freeze_coupon_campaign_store();

drop trigger if exists coupon_campaigns_set_updated_at on public.coupon_campaigns;
create trigger coupon_campaigns_set_updated_at before update on public.coupon_campaigns
  for each row execute function public.set_updated_at();

alter table public.coupon_campaigns enable row level security;

-- ── Coupons join a campaign; each use remembers the campaign it counted for ──

alter table public.coupons add column if not exists coupon_campaign_id uuid references public.coupon_campaigns (id) on delete restrict;
create index if not exists coupons_coupon_campaign_idx on public.coupons (coupon_campaign_id);

alter table public.coupon_redemptions add column if not exists coupon_campaign_id uuid references public.coupon_campaigns (id) on delete restrict;
create index if not exists coupon_redemptions_coupon_campaign_idx on public.coupon_redemptions (coupon_campaign_id, status);

-- A coupon joins only a campaign of the same kind: a shop's coupon its shop's
-- campaign, a CPSE coupon a CPSE campaign. Personal (reward) coupons never.
create or replace function public.check_coupon_campaign()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_store uuid;
begin
  if new.coupon_campaign_id is null then
    return new;
  end if;
  select store_id into v_store from public.coupon_campaigns where id = new.coupon_campaign_id;
  if not found then
    raise exception 'CAMPAIGN_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_store is distinct from new.store_id or new.customer_id is not null then
    raise exception 'CAMPAIGN_SCOPE' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists coupons_check_campaign on public.coupons;
create trigger coupons_check_campaign before insert or update of coupon_campaign_id, store_id, customer_id on public.coupons
  for each row execute function public.check_coupon_campaign();

-- What a campaign has given: discount and waived delivery on uses still applied.
create or replace function public.coupon_campaign_spent(p_campaign_id uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select coalesce(sum(discount_paise + waived_delivery_paise), 0)::integer
    from public.coupon_redemptions
   where coupon_campaign_id = p_campaign_id and status = 'applied';
$$;

revoke all on function public.coupon_campaign_spent(uuid) from public, anon, authenticated;
grant execute on function public.coupon_campaign_spent(uuid) to service_role;

create or replace function public.coupon_campaign_stats(p_campaign_ids uuid[])
returns table (campaign_id uuid, spent_paise bigint, uses integer, customers integer)
language sql
stable
set search_path = public
as $$
  select coupon_campaign_id,
         sum(discount_paise + waived_delivery_paise)::bigint,
         count(*)::integer,
         count(distinct customer_id)::integer
    from public.coupon_redemptions
   where coupon_campaign_id = any (p_campaign_ids) and status = 'applied'
   group by coupon_campaign_id;
$$;

revoke all on function public.coupon_campaign_stats(uuid[]) from public, anon, authenticated;
grant execute on function public.coupon_campaign_stats(uuid[]) to service_role;

-- The budget check, as the use is recorded (inside create_order's transaction,
-- after the coupon row is locked; the campaign is locked last).
create or replace function public.charge_coupon_campaign()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_campaign public.coupon_campaigns%rowtype;
  v_amount   integer;
begin
  select coupon_campaign_id into new.coupon_campaign_id from public.coupons where id = new.coupon_id;
  if new.coupon_campaign_id is null then
    return new;
  end if;

  select * into v_campaign from public.coupon_campaigns where id = new.coupon_campaign_id for update;
  if not v_campaign.is_active or now() < v_campaign.starts_at or now() >= v_campaign.ends_at then
    raise exception 'COUPON_INVALID:campaign_over' using errcode = 'P0001';
  end if;

  v_amount := new.discount_paise + new.waived_delivery_paise;
  if v_amount > 0 then
    if v_campaign.spent_paise::bigint + v_amount > v_campaign.budget_paise then
      raise exception 'COUPON_INVALID:budget_used' using errcode = 'P0001';
    end if;
    update public.coupon_campaigns set spent_paise = spent_paise + v_amount where id = v_campaign.id;
  end if;
  return new;
end;
$$;

revoke all on function public.charge_coupon_campaign() from public, anon, authenticated;

drop trigger if exists coupon_redemptions_charge_campaign on public.coupon_redemptions;
create trigger coupon_redemptions_charge_campaign before insert on public.coupon_redemptions
  for each row execute function public.charge_coupon_campaign();

-- A use keeps the campaign it counted for, and (once counted) its amounts.
create or replace function public.freeze_redemption_campaign()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.coupon_campaign_id is distinct from old.coupon_campaign_id then
    raise exception 'A coupon use keeps its campaign' using errcode = 'P0001';
  end if;
  if old.coupon_campaign_id is not null
     and (new.discount_paise <> old.discount_paise or new.waived_delivery_paise <> old.waived_delivery_paise) then
    raise exception 'A counted coupon use keeps its amounts' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists coupon_redemptions_freeze_campaign on public.coupon_redemptions;
create trigger coupon_redemptions_freeze_campaign before update of coupon_campaign_id, discount_paise, waived_delivery_paise on public.coupon_redemptions
  for each row execute function public.freeze_redemption_campaign();

-- A reversed use (cancelled or rejected order) gives its amount back.
create or replace function public.release_coupon_campaign()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.coupon_campaigns
     set spent_paise = greatest(spent_paise - (old.discount_paise + old.waived_delivery_paise), 0)
   where id = old.coupon_campaign_id;
  return null;
end;
$$;

revoke all on function public.release_coupon_campaign() from public, anon, authenticated;

drop trigger if exists coupon_redemptions_release_campaign on public.coupon_redemptions;
create trigger coupon_redemptions_release_campaign after update of status on public.coupon_redemptions
  for each row
  when (old.status = 'applied' and new.status = 'reversed' and old.coupon_campaign_id is not null)
  execute function public.release_coupon_campaign();

-- ── Admin log ───────────────────────────────────────────────────────────────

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
  'rider_incentive_created', 'rider_incentive_changed', 'rider_earning_adjusted',
  'reward_campaign_created', 'reward_campaign_changed',
  'coupon_campaign_created', 'coupon_campaign_changed'
));
alter table public.admin_actions drop constraint if exists admin_actions_target_type;
alter table public.admin_actions add constraint admin_actions_target_type
  check (target_type in ('store', 'account', 'admin', 'settings', 'voucher_brand', 'voucher_order', 'delivery', 'delivery_provider',
    'delivery_zone', 'rider', 'coupon', 'referral', 'reward_campaign', 'coupon_campaign'));
