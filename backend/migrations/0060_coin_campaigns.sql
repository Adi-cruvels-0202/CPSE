-- 0060_coin_campaigns.sql
-- Coin campaigns with budgets (spec §3.8, part 1).
--
-- A campaign gives extra CPSE coins on completed orders placed while it runs:
--   multiplier  the normal coins × N (2× = "double coins"), the extra part only;
--   bonus       a fixed number of coins per order above a minimum.
-- CPSE runs campaigns for every shop, some shop types or some cities; a shop
-- runs one for itself and pays for the coins it gives.
--
-- Every campaign has a coin budget. Campaign coins go through the coin ledger
-- (kind 'bonus', so the return window, expiry and refund reversal all apply)
-- and each one is recorded once in reward_campaign_grants with what the coins
-- were worth and who pays. What a campaign has spent is always worked out from
-- those rows (less any coins taken back by refunds), never kept as a running
-- total. The campaign row is locked while coins are given, so two orders
-- finishing together cannot go past the budget: the last one gets what is left.
--
-- Campaign coins are their own trigger (orders_zz_campaign_coins), which runs
-- after every other completion trigger and locks the customer's wallet before
-- any campaign. So a campaign lock is always the last lock a completion takes,
-- and two completions can never wait on each other in a circle.
-- Both tables are written only by the service role (RLS on, no policies).

-- ── Campaigns ───────────────────────────────────────────────────────────────

create table if not exists public.reward_campaigns (
  id                uuid primary key default gen_random_uuid(),
  name              text not null,
  description       text,
  kind              text not null,
  multiplier        numeric(3, 1),
  bonus_coins       integer,
  min_order_paise   integer not null default 0,
  -- CPSE campaigns only: limit to shop types and/or cities (lower case). Null = all.
  -- A bonus campaign uses its own minimum, not the programme's minimum to earn.
  shop_categories   text[],
  cities            text[],
  -- A shop's own campaign (the shop pays). Null = a CPSE campaign (CPSE pays).
  store_id          uuid references public.stores (id) on delete restrict,
  budget_coins      integer not null,
  max_per_customer  integer,
  starts_at         timestamptz not null,
  ends_at           timestamptz not null,
  is_active         boolean not null default true,
  -- When it was last switched off: orders placed before that still get their coins.
  paused_at         timestamptz,
  -- A shop's campaign gives nothing until CPSE approves it (the shop pays for
  -- real CPSE coins, and settlement with shops is not automatic yet). Changing
  -- its budget, offer or end clears the approval.
  approved_at       timestamptz,
  approved_by       uuid references public.platform_admins (id) on delete restrict,
  created_by_type   text not null,
  created_by        uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint reward_campaigns_name_len check (char_length(name) between 1 and 80),
  constraint reward_campaigns_description_len check (description is null or char_length(description) <= 300),
  constraint reward_campaigns_kind check (
    (kind = 'multiplier' and multiplier is not null and multiplier between 1.1 and 5 and bonus_coins is null)
    or (kind = 'bonus' and bonus_coins is not null and bonus_coins between 1 and 100000 and multiplier is null)
  ),
  constraint reward_campaigns_cities_lower check (cities is null or array_to_string(cities, '|') = lower(btrim(array_to_string(cities, '|')))),
  constraint reward_campaigns_min_order check (min_order_paise between 0 and 100000000),
  constraint reward_campaigns_budget check (budget_coins between 1 and 100000000),
  constraint reward_campaigns_per_customer check (max_per_customer is null or max_per_customer between 1 and 1000),
  constraint reward_campaigns_window check (ends_at > starts_at and ends_at <= starts_at + interval '366 days'),
  constraint reward_campaigns_shop_scope check (store_id is null or (shop_categories is null and cities is null)),
  constraint reward_campaigns_paused check (is_active = (paused_at is null)),
  constraint reward_campaigns_approval check ((approved_at is null) = (approved_by is null)),
  constraint reward_campaigns_creator check (
    (created_by_type = 'admin' and store_id is null) or (created_by_type = 'merchant' and store_id is not null)
  )
);

create index if not exists reward_campaigns_store_idx on public.reward_campaigns (store_id);
create index if not exists reward_campaigns_approved_by_idx on public.reward_campaigns (approved_by);
create index if not exists reward_campaigns_running_idx on public.reward_campaigns (starts_at, ends_at) where is_active;

drop trigger if exists reward_campaigns_set_updated_at on public.reward_campaigns;
create trigger reward_campaigns_set_updated_at before update on public.reward_campaigns
  for each row execute function public.set_updated_at();

alter table public.reward_campaigns enable row level security;

-- ── Grants: each campaign credit, once, with its value and who pays ─────────

create table if not exists public.reward_campaign_grants (
  id                  uuid primary key default gen_random_uuid(),
  -- Financial records: nothing they point at can be deleted from under them.
  campaign_id         uuid not null references public.reward_campaigns (id) on delete restrict,
  ledger_entry_id     uuid not null references public.reward_ledger (id) on delete restrict,
  customer_id         uuid not null references public.customers (id) on delete restrict,
  order_id            uuid references public.orders (id) on delete restrict,
  store_id            uuid references public.stores (id) on delete restrict,
  -- Who pays for these coins: the shop, or CPSE when null.
  funded_by_store_id  uuid references public.stores (id) on delete restrict,
  coins               integer not null,
  coin_value_paise    integer not null,
  value_paise         integer not null,
  created_at          timestamptz not null default now(),
  constraint reward_campaign_grants_coins check (coins between 1 and 100000000),
  constraint reward_campaign_grants_value check (coin_value_paise between 1 and 100000 and value_paise = coins::bigint * coin_value_paise)
);

create unique index if not exists reward_campaign_grants_entry_key on public.reward_campaign_grants (ledger_entry_id);
create index if not exists reward_campaign_grants_campaign_idx on public.reward_campaign_grants (campaign_id, customer_id);
create index if not exists reward_campaign_grants_customer_idx on public.reward_campaign_grants (customer_id);
create index if not exists reward_campaign_grants_order_idx on public.reward_campaign_grants (order_id);
create index if not exists reward_campaign_grants_store_idx on public.reward_campaign_grants (store_id);
create index if not exists reward_campaign_grants_funder_idx on public.reward_campaign_grants (funded_by_store_id);

alter table public.reward_campaign_grants enable row level security;

create or replace function public.reject_campaign_grant_change()
returns trigger
language plpgsql
as $$
begin
  raise exception 'reward_campaign_grants is append-only' using errcode = 'P0001';
end;
$$;

drop trigger if exists reward_campaign_grants_append_only on public.reward_campaign_grants;
create trigger reward_campaign_grants_append_only before update or delete on public.reward_campaign_grants
  for each row execute function public.reject_campaign_grant_change();

-- Coins a campaign has given, less those taken back by refunds.
create or replace function public.reward_campaign_spent(p_campaign_id uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select coalesce(sum(g.coins), 0)::integer - coalesce((
    select sum(r.coins) from public.reward_ledger r
      join public.reward_campaign_grants g2 on g2.ledger_entry_id = r.reference_entry_id
     where g2.campaign_id = p_campaign_id and r.kind = 'reversal'
  ), 0)::integer
  from public.reward_campaign_grants g
  where g.campaign_id = p_campaign_id;
$$;

revoke all on function public.reward_campaign_spent(uuid) from public, anon, authenticated;
grant execute on function public.reward_campaign_spent(uuid) to service_role;

-- What each campaign has given, for the admin and shop screens: coins and their
-- value, less what refunds took back (valued at the coin value of the grant).
create or replace function public.reward_campaign_stats(p_campaign_ids uuid[])
returns table (campaign_id uuid, coins_given integer, coins_taken_back integer, value_paise bigint, value_taken_back_paise bigint, customers integer, orders integer)
language sql
stable
set search_path = public
as $$
  select g.campaign_id,
         sum(g.coins)::integer,
         coalesce(sum(r.back), 0)::integer,
         sum(g.value_paise)::bigint,
         coalesce(sum(r.back::bigint * g.coin_value_paise), 0)::bigint,
         count(distinct g.customer_id)::integer,
         count(distinct g.order_id)::integer
    from public.reward_campaign_grants g
    left join lateral (
      select sum(l.coins) as back from public.reward_ledger l where l.reference_entry_id = g.ledger_entry_id and l.kind = 'reversal'
    ) r on true
   where g.campaign_id = any (p_campaign_ids)
   group by g.campaign_id;
$$;

revoke all on function public.reward_campaign_stats(uuid[]) from public, anon, authenticated;
grant execute on function public.reward_campaign_stats(uuid[]) to service_role;

-- ── Campaign coins, after every other completion trigger ───────────────────
-- 0050's earn_platform_coins (base coins and bonuses) is unchanged and runs
-- first; this reads the base coins it posted for the multiplier.

create or replace function public.give_campaign_coins()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rules     public.reward_settings%rowtype;
  v_category  text;
  v_city      text;
  v_eligible  integer;
  v_base      integer;
  v_avail_at  timestamptz;
  v_expires   timestamptz;
  v_total     integer := 0;
  v_names     text[] := '{}';
  v_campaign  public.reward_campaigns%rowtype;
  v_extra     integer;
  v_used      integer;
  v_posted    jsonb;
begin
  select * into v_rules from public.reward_settings where id;
  if not found or not v_rules.is_active then
    return null;
  end if;

  select shop_category::text, lower(btrim(city)) into v_category, v_city from public.stores where id = new.store_id;
  if v_category is not null and v_category = any (v_rules.excluded_shop_categories) then
    return null;
  end if;

  v_eligible := greatest(new.subtotal_paise - new.discount_paise, 0);

  -- Cheap look first (no lock): nothing to do for most orders.
  if not exists (
    select 1 from public.reward_campaigns c
     where (c.is_active or new.placed_at < c.paused_at)
       and new.placed_at >= c.starts_at and new.placed_at < c.ends_at
       and (c.store_id is null or (c.store_id = new.store_id and c.approved_at is not null))
  ) then
    return null;
  end if;

  -- The customer's wallet before any campaign: the same lock order everywhere.
  insert into public.reward_wallets (customer_id) values (new.customer_id) on conflict (customer_id) do nothing;
  perform 1 from public.reward_wallets where customer_id = new.customer_id for update;

  select coins into v_base from public.reward_ledger where idempotency_key = 'earn:' || new.id;
  v_base := coalesce(v_base, 0);
  v_avail_at := now() + make_interval(days => v_rules.pending_days);
  v_expires := case when v_rules.expiry_days is null then null else v_avail_at + make_interval(days => v_rules.expiry_days) end;

  -- Campaigns running when the order was PLACED: an order placed before the end,
  -- or before the campaign was switched off, still earns when it completes
  -- later. Shop campaigns only once CPSE approved them. That cover this shop, with budget
  -- left and this customer under the limit. Locked in a fixed order; the budget
  -- and the limit are checked again under the lock.
  for v_campaign in
    select * from public.reward_campaigns c
     where (c.is_active or new.placed_at < c.paused_at)
       and new.placed_at >= c.starts_at and new.placed_at < c.ends_at
       and (c.store_id is null or (c.store_id = new.store_id and c.approved_at is not null))
       and (c.shop_categories is null or v_category = any (c.shop_categories))
       and (c.cities is null or v_city = any (c.cities))
       and v_eligible >= c.min_order_paise
       and public.reward_campaign_spent(c.id) < c.budget_coins
       and (c.max_per_customer is null or (select count(*) from public.reward_campaign_grants g
                                            where g.campaign_id = c.id and g.customer_id = new.customer_id) < c.max_per_customer)
     order by c.created_at, c.id
     for update of c
  loop
    if v_campaign.max_per_customer is not null then
      select count(*) into v_used from public.reward_campaign_grants
       where campaign_id = v_campaign.id and customer_id = new.customer_id;
      continue when v_used >= v_campaign.max_per_customer;
    end if;

    v_extra := coalesce(case when v_campaign.kind = 'multiplier' then floor(v_base * (v_campaign.multiplier - 1))::integer
                             when v_campaign.kind = 'bonus' then v_campaign.bonus_coins end, 0);
    -- Never past the budget, and never a grant whose value would not fit (integer paise).
    v_extra := least(v_extra, greatest(v_campaign.budget_coins - public.reward_campaign_spent(v_campaign.id), 0),
                     100000000, 2147483647 / v_rules.coin_value_paise);
    continue when v_extra < 1;

    v_posted := public.post_reward_entry(new.customer_id, 'bonus', v_extra, left(v_campaign.name, 280),
      'campaign:' || v_campaign.id || ':' || new.id, new.id, new.store_id, null, null, v_avail_at, v_expires);
    if not (v_posted->>'replayed')::boolean then
      insert into public.reward_campaign_grants (campaign_id, ledger_entry_id, customer_id, order_id, store_id,
        funded_by_store_id, coins, coin_value_paise, value_paise)
      values (v_campaign.id, (v_posted->>'entry_id')::uuid, new.customer_id, new.id, new.store_id,
        v_campaign.store_id, v_extra, v_rules.coin_value_paise, v_extra * v_rules.coin_value_paise);
      v_total := v_total + v_extra;
      v_names := v_names || v_campaign.name;
    end if;
  end loop;

  if v_total > 0 then
    insert into public.notifications (customer_id, type, title, body, payload)
    values (new.customer_id, 'loyalty_updated',
      v_total || ' extra CPSE coins',
      'From ' || array_to_string(v_names, ', ') || ' on order ' || new.order_number || '.',
      jsonb_build_object('kind', 'campaign_coins', 'order_id', new.id, 'order_number', new.order_number, 'coins', v_total));
  end if;
  return null;
end;
$$;

revoke all on function public.give_campaign_coins() from public, anon, authenticated;

-- Named to sort after orders_earn_platform_coins, orders_reward_referral and
-- orders_settle_benefits (triggers fire in name order).
drop trigger if exists orders_zz_campaign_coins on public.orders;
create trigger orders_zz_campaign_coins
  after update of status on public.orders
  for each row
  when (old.status is distinct from new.status and new.status = 'completed')
  execute function public.give_campaign_coins();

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
  'reward_campaign_created', 'reward_campaign_changed'
));
alter table public.admin_actions drop constraint if exists admin_actions_target_type;
alter table public.admin_actions add constraint admin_actions_target_type
  check (target_type in ('store', 'account', 'admin', 'settings', 'voucher_brand', 'voucher_order', 'delivery', 'delivery_provider',
    'delivery_zone', 'rider', 'coupon', 'referral', 'reward_campaign'));
