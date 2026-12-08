-- 0053_vouchers.sql
-- Platform rewards, Phase 2b: spend CPSE coins on brand gift vouchers
-- (Hubble, or the mock provider until partner access arrives).
--
-- The safety flow, so a customer never loses coins and never gets a voucher
-- they did not pay for:
--
--   1. create_voucher_order: one transaction inserts the voucher order
--      (status 'issuing') and takes the coins with a 'redeem' ledger entry.
--      Not enough coins, or spending paused → the whole thing rolls back.
--      The customer's idempotency key makes a retried tap a replay.
--   2. The app asks the provider to issue, quoting our voucher order id as
--      the provider's reference (so the provider de-duplicates retries).
--   3. complete_voucher_order stores the code; fail_voucher_order gives
--      the coins back ('redeem_return') — each at most once, under a row lock.
--   4. If the provider call times out (we do not know whether it issued),
--      the order stays 'issuing' and the reconciliation job asks the provider
--      by our reference, then completes or fails it. Coins are never returned
--      for an order the provider may still have issued.

-- ── Settings ────────────────────────────────────────────────────────────────

alter table public.reward_settings add column if not exists vouchers_enabled boolean not null default false;
alter table public.reward_settings add column if not exists max_vouchers_per_day integer default 3;

alter table public.reward_settings drop constraint if exists reward_settings_voucher_limits;
alter table public.reward_settings add constraint reward_settings_voucher_limits
  check (max_vouchers_per_day is null or max_vouchers_per_day between 1 and 100);

-- ── Catalogue ───────────────────────────────────────────────────────────────

create table if not exists public.voucher_brands (
  id                   uuid primary key default gen_random_uuid(),
  provider             text not null,
  provider_brand_id    text not null,
  name                 text not null,
  category             text,
  description          text,
  terms                text,
  logo_url             text,
  -- The face values a customer can pick, in paise (e.g. {10000, 25000, 50000}).
  denominations_paise  integer[] not null,
  -- Off until an admin reviews it: syncing a catalogue never shows a brand by itself.
  is_active            boolean not null default false,
  sort_order           integer not null default 0,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint voucher_brands_provider check (provider in ('mock', 'hubble')),
  constraint voucher_brands_denominations check (cardinality(denominations_paise) between 1 and 20 and 0 < all (denominations_paise))
);

create unique index if not exists voucher_brands_provider_key on public.voucher_brands (provider, provider_brand_id);
create index if not exists voucher_brands_active_idx on public.voucher_brands (is_active, sort_order);

drop trigger if exists voucher_brands_set_updated_at on public.voucher_brands;
create trigger voucher_brands_set_updated_at before update on public.voucher_brands
  for each row execute function public.set_updated_at();

alter table public.voucher_brands enable row level security;

-- ── Orders ──────────────────────────────────────────────────────────────────

create table if not exists public.voucher_orders (
  id                  uuid primary key default gen_random_uuid(),
  customer_id         uuid not null references public.customers (id) on delete restrict,
  brand_id            uuid not null references public.voucher_brands (id) on delete restrict,
  provider            text not null,
  brand_name          text not null,
  denomination_paise  integer not null,
  coins               integer not null,
  coin_value_paise    integer not null,
  status              text not null default 'issuing',
  idempotency_key     text not null,
  provider_order_ref  text,
  -- The voucher itself: only ever returned to its owner.
  code                text,
  pin                 text,
  valid_until         date,
  failure_reason      text,
  attempts            integer not null default 0,
  last_attempt_at     timestamptz,
  issued_at           timestamptz,
  failed_at           timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint voucher_orders_status check (status in ('issuing', 'issued', 'failed')),
  constraint voucher_orders_amounts check (denomination_paise > 0 and coins > 0 and coin_value_paise > 0),
  constraint voucher_orders_issued_has_code check (status <> 'issued' or code is not null)
);

create unique index if not exists voucher_orders_customer_key on public.voucher_orders (customer_id, idempotency_key);
create index if not exists voucher_orders_customer_idx on public.voucher_orders (customer_id, created_at desc);
create index if not exists voucher_orders_brand_idx on public.voucher_orders (brand_id);
create index if not exists voucher_orders_issuing_idx on public.voucher_orders (created_at) where status = 'issuing';

drop trigger if exists voucher_orders_set_updated_at on public.voucher_orders;
create trigger voucher_orders_set_updated_at before update on public.voucher_orders
  for each row execute function public.set_updated_at();

alter table public.voucher_orders enable row level security;

-- ── Admin log ───────────────────────────────────────────────────────────────

alter table public.admin_actions drop constraint if exists admin_actions_action;
alter table public.admin_actions add constraint admin_actions_action check (action in (
  'store_approved', 'store_rejected', 'store_verification_revoked', 'store_unpublished',
  'account_suspended', 'account_reinstated',
  'admin_added', 'admin_role_changed', 'admin_removed',
  'reward_settings_changed', 'reward_coins_credited', 'reward_coins_debited',
  'reward_redemption_suspended', 'reward_redemption_reinstated',
  'voucher_brand_changed', 'voucher_catalogue_synced', 'voucher_order_resolved'
));
alter table public.admin_actions drop constraint if exists admin_actions_target_type;
alter table public.admin_actions add constraint admin_actions_target_type
  check (target_type in ('store', 'account', 'admin', 'settings', 'voucher_brand', 'voucher_order'));

-- ── Functions ───────────────────────────────────────────────────────────────

-- Step 1: the order and the coins, together or not at all.
create or replace function public.create_voucher_order(
  p_customer_id uuid, p_brand_id uuid, p_denomination_paise integer, p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.voucher_orders%rowtype;
  v_settings public.reward_settings%rowtype;
  v_brand    public.voucher_brands%rowtype;
  v_coins    integer;
  v_today    integer;
  v_id       uuid;
begin
  select * into v_existing from public.voucher_orders
   where customer_id = p_customer_id and idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('voucher_order_id', v_existing.id, 'replayed', true);
  end if;

  select * into v_settings from public.reward_settings limit 1;
  if not found or not v_settings.vouchers_enabled then
    raise exception 'VOUCHERS_OFF' using errcode = 'P0001';
  end if;

  select * into v_brand from public.voucher_brands where id = p_brand_id;
  if not found or not v_brand.is_active or not (p_denomination_paise = any (v_brand.denominations_paise)) then
    raise exception 'VOUCHER_UNAVAILABLE' using errcode = 'P0001';
  end if;

  -- One wallet lock serialises this customer's voucher orders, so the daily
  -- limit below cannot be raced either.
  insert into public.reward_wallets (customer_id) values (p_customer_id) on conflict (customer_id) do nothing;
  perform 1 from public.reward_wallets where customer_id = p_customer_id for update;

  if v_settings.max_vouchers_per_day is not null then
    select count(*) into v_today from public.voucher_orders
     where customer_id = p_customer_id and status <> 'failed' and created_at > now() - interval '24 hours';
    if v_today >= v_settings.max_vouchers_per_day then
      raise exception 'VOUCHER_DAILY_LIMIT:%', v_settings.max_vouchers_per_day using errcode = 'P0001';
    end if;
  end if;

  v_coins := ceil(p_denomination_paise::numeric / v_settings.coin_value_paise)::integer;

  insert into public.voucher_orders (customer_id, brand_id, provider, brand_name, denomination_paise, coins, coin_value_paise, idempotency_key)
  values (p_customer_id, v_brand.id, v_brand.provider, v_brand.name, p_denomination_paise, v_coins, v_settings.coin_value_paise, p_idempotency_key)
  returning id into v_id;

  -- Raises INSUFFICIENT_COINS / REDEMPTION_SUSPENDED, undoing the insert.
  perform public.post_reward_entry(p_customer_id, 'redeem', v_coins,
    format('%s voucher, ₹%s', v_brand.name, trim(to_char(p_denomination_paise / 100.0, 'FM999999990.00'))),
    'voucher:' || v_id || ':redeem');

  return jsonb_build_object('voucher_order_id', v_id, 'replayed', false);
end;
$$;

revoke all on function public.create_voucher_order(uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function public.create_voucher_order(uuid, uuid, integer, text) to service_role;

-- Step 3a: the provider issued it.
create or replace function public.complete_voucher_order(
  p_id uuid, p_provider_order_ref text, p_code text, p_pin text, p_valid_until date
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.voucher_orders%rowtype;
begin
  select * into v_order from public.voucher_orders where id = p_id for update;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_order.status = 'issued' then return 'already_issued'; end if;
  if v_order.status = 'failed' then
    -- The provider issued after we gave up. Never happens with the flow
    -- above (we fail only on a definite provider failure); flagged for ops.
    return 'conflict';
  end if;
  if p_code is null or length(trim(p_code)) = 0 then raise exception 'NO_CODE' using errcode = 'P0001'; end if;
  update public.voucher_orders
     set status = 'issued', provider_order_ref = p_provider_order_ref, code = p_code, pin = p_pin,
         valid_until = p_valid_until, issued_at = now(), failure_reason = null
   where id = p_id;
  return 'issued';
end;
$$;

revoke all on function public.complete_voucher_order(uuid, text, text, text, date) from public, anon, authenticated;
grant execute on function public.complete_voucher_order(uuid, text, text, text, date) to service_role;

-- Step 3b: the provider definitely did not issue it — the coins go back, once.
create or replace function public.fail_voucher_order(p_id uuid, p_reason text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.voucher_orders%rowtype;
begin
  select * into v_order from public.voucher_orders where id = p_id for update;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_order.status <> 'issuing' then return 'already_' || v_order.status; end if;
  update public.voucher_orders set status = 'failed', failure_reason = left(p_reason, 300), failed_at = now() where id = p_id;
  perform public.post_reward_entry(v_order.customer_id, 'redeem_return', v_order.coins,
    format('%s voucher could not be issued: coins returned', v_order.brand_name),
    'voucher:' || p_id || ':return');
  return 'failed';
end;
$$;

revoke all on function public.fail_voucher_order(uuid, text) from public, anon, authenticated;
grant execute on function public.fail_voucher_order(uuid, text) to service_role;
