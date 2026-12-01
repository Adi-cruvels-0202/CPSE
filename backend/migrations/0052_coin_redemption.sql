-- 0052 — spending CPSE coins at checkout.
--
-- Delivery Network & Rewards spec 2.5 (local merchant coin redemption):
-- a customer uses coins for a discount on a shop order, within the limits
-- the admin sets, at shops that take part. Works for one shop and for a
-- multi-shop checkout (0048_multi_store_checkout).
--
-- Safety: the coins are taken in the SAME transaction that creates the
-- order (create_order_with_coins / create_checkout_group_with_coins wrap
-- the existing functions without changing them). If the wallet no longer has
-- the coins — another checkout spent them a moment ago — the whole order
-- is rolled back. A cancelled or rejected order gives its coins back.
-- Every redemption records who funds the discount (platform / shop).
--
-- Idempotent.

-- ── Rules for spending ──────────────────────────────────────────────────────
alter table public.reward_settings add column if not exists redemption_enabled boolean not null default false;
alter table public.reward_settings add column if not exists min_redeem_coins integer not null default 0;
-- At most this share of the items' value (after any coupon and shop points).
alter table public.reward_settings add column if not exists max_redeem_percent integer not null default 20;
alter table public.reward_settings add column if not exists max_redeem_coins_per_order integer;
alter table public.reward_settings add column if not exists max_redeem_paise_per_order integer;
alter table public.reward_settings add column if not exists min_order_paise_to_redeem integer not null default 0;
alter table public.reward_settings add column if not exists coins_stack_with_coupons boolean not null default true;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'reward_settings_redeem_limits') then
    alter table public.reward_settings add constraint reward_settings_redeem_limits check (
      min_redeem_coins >= 0
      and max_redeem_percent between 0 and 100
      and (max_redeem_coins_per_order is null or max_redeem_coins_per_order >= 1)
      and (max_redeem_paise_per_order is null or max_redeem_paise_per_order >= 1)
      and min_order_paise_to_redeem >= 0
    );
  end if;
end $$;

-- ── Shops taking part ───────────────────────────────────────────────────────
-- No row = the shop accepts coins and the platform pays for the discount.
create table if not exists public.store_reward_participation (
  store_id                 uuid primary key references public.stores (id) on delete cascade,
  accepts_coins            boolean not null default true,
  -- The shop's share of a coin discount (0 = all paid by the platform).
  merchant_funded_percent  integer not null default 0,
  updated_at               timestamptz not null default now(),
  created_at               timestamptz not null default now(),
  constraint store_reward_participation_share check (merchant_funded_percent between 0 and 100)
);

drop trigger if exists store_reward_participation_set_updated_at on public.store_reward_participation;
create trigger store_reward_participation_set_updated_at before update on public.store_reward_participation
  for each row execute function public.set_updated_at();

alter table public.store_reward_participation enable row level security;

-- ── On the order ────────────────────────────────────────────────────────────
alter table public.orders add column if not exists coins_redeemed integer not null default 0;
alter table public.orders add column if not exists coin_discount_paise integer not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_coins_nonneg') then
    alter table public.orders add constraint orders_coins_nonneg check (coins_redeemed >= 0 and coin_discount_paise >= 0);
  end if;
end $$;

-- ── Who pays for each coin discount ─────────────────────────────────────────
create table if not exists public.reward_funding_records (
  id                 uuid primary key default gen_random_uuid(),
  order_id           uuid not null references public.orders (id) on delete cascade,
  store_id           uuid not null references public.stores (id) on delete cascade,
  customer_id        uuid not null references public.customers (id) on delete cascade,
  coins              integer not null,
  discount_paise     integer not null,
  platform_paise     integer not null,
  merchant_paise     integer not null,
  -- pending: to be settled with the shop; reversed: the order was called off.
  status             text not null default 'pending',
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint reward_funding_records_split check (platform_paise >= 0 and merchant_paise >= 0 and platform_paise + merchant_paise = discount_paise),
  constraint reward_funding_records_status check (status in ('pending', 'settled', 'reversed'))
);

create unique index if not exists reward_funding_records_order_key on public.reward_funding_records (order_id);
create index if not exists reward_funding_records_store_idx on public.reward_funding_records (store_id, created_at desc);
create index if not exists reward_funding_records_customer_idx on public.reward_funding_records (customer_id);

drop trigger if exists reward_funding_records_set_updated_at on public.reward_funding_records;
create trigger reward_funding_records_set_updated_at before update on public.reward_funding_records
  for each row execute function public.set_updated_at();

alter table public.reward_funding_records enable row level security;

-- ── Ledger: spending and getting coins back ─────────────────────────────────
alter table public.reward_ledger drop constraint if exists reward_ledger_kind;
alter table public.reward_ledger add constraint reward_ledger_kind check (kind in (
  'earn', 'bonus', 'mature', 'reversal', 'expire', 'adjust_credit', 'adjust_debit',
  'reserve', 'release', 'redeem', 'redeem_return'
));

create or replace function public.post_reward_entry(
  p_customer_id uuid, p_kind text, p_coins integer, p_reason text, p_idempotency_key text,
  p_order_id uuid default null, p_store_id uuid default null, p_basis_paise integer default null,
  p_reference_entry_id uuid default null, p_available_at timestamptz default null, p_expires_at timestamptz default null,
  p_created_by_type text default 'system', p_created_by_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_wallet    public.reward_wallets%rowtype;
  v_existing  public.reward_ledger%rowtype;
  v_available integer;
  v_pending   integer;
  v_pending_part integer := 0;
  v_entry     uuid;
  v_matures   boolean;
begin
  if p_coins is null or p_coins < 1 then
    raise exception 'BAD_COINS' using errcode = 'P0001';
  end if;

  insert into public.reward_wallets (customer_id) values (p_customer_id) on conflict (customer_id) do nothing;
  select * into v_wallet from public.reward_wallets where customer_id = p_customer_id for update;

  select * into v_existing from public.reward_ledger where idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('entry_id', v_existing.id, 'replayed', true,
      'available', v_wallet.available, 'pending', v_wallet.pending);
  end if;

  v_available := v_wallet.available;
  v_pending := v_wallet.pending;

  case p_kind
    when 'earn', 'bonus' then
      v_matures := p_available_at is not null and p_available_at > now();
      if v_matures then v_pending := v_pending + p_coins; else v_available := v_available + p_coins; end if;
    when 'mature' then
      if p_coins > v_pending then raise exception 'NOT_PENDING' using errcode = 'P0001'; end if;
      v_pending := v_pending - p_coins;
      v_available := v_available + p_coins;
    when 'adjust_credit' then
      v_available := v_available + p_coins;
    when 'redeem' then
      -- Spending coins at checkout: only from usable coins, never while paused.
      if v_wallet.redemption_suspended_at is not null then
        raise exception 'REDEMPTION_SUSPENDED' using errcode = 'P0001';
      end if;
      if p_coins > greatest(v_available, 0) then raise exception 'INSUFFICIENT_COINS:%', v_available using errcode = 'P0001'; end if;
      v_available := v_available - p_coins;
    when 'redeem_return' then
      -- An order that used coins was cancelled: they come back.
      v_available := v_available + p_coins;
    when 'adjust_debit', 'expire' then
      if p_coins > greatest(v_available, 0) then raise exception 'INSUFFICIENT_COINS:%', v_available using errcode = 'P0001'; end if;
      v_available := v_available - p_coins;
    when 'reversal' then
      -- Take back from what is still pending first, then from available
      -- (which may go below zero if the coins were already spent).
      v_pending_part := least(p_coins, v_pending);
      v_pending := v_pending - v_pending_part;
      v_available := v_available - (p_coins - v_pending_part);
    else
      raise exception 'UNSUPPORTED_KIND:%', p_kind using errcode = 'P0001';
  end case;

  insert into public.reward_ledger (customer_id, kind, coins, available_after, pending_after, order_id, store_id, basis_paise,
    reference_entry_id, reason, idempotency_key, available_at, expires_at, created_by_type, created_by_id)
  values (p_customer_id, p_kind, p_coins, v_available, v_pending, p_order_id, p_store_id, p_basis_paise,
    p_reference_entry_id, p_reason, p_idempotency_key,
    case when p_kind in ('earn', 'bonus') then coalesce(p_available_at, now()) end,
    p_expires_at, p_created_by_type, p_created_by_id)
  returning id into v_entry;

  update public.reward_wallets
     set available = v_available,
         pending = v_pending,
         lifetime_earned = lifetime_earned + case when p_kind in ('earn', 'bonus', 'adjust_credit') then p_coins
                                                  when p_kind = 'reversal' then -p_coins else 0 end,
         lifetime_expired = lifetime_expired + case when p_kind = 'expire' then p_coins else 0 end,
         lifetime_redeemed = greatest(lifetime_redeemed + case when p_kind = 'redeem' then p_coins
                                                               when p_kind = 'redeem_return' then -p_coins else 0 end, 0)
   where customer_id = p_customer_id;

  return jsonb_build_object('entry_id', v_entry, 'replayed', false, 'available', v_available, 'pending', v_pending);
end;
$$;

revoke all on function public.post_reward_entry(uuid, text, integer, text, text, uuid, uuid, integer, uuid, timestamptz, timestamptz, text, uuid) from public, anon, authenticated;
grant execute on function public.post_reward_entry(uuid, text, integer, text, text, uuid, uuid, integer, uuid, timestamptz, timestamptz, text, uuid) to service_role;

create or replace function public.expire_reward_coins(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_customer record;
  v_due      integer;
  v_used     integer;
  v_lapse    integer;
  v_total    integer := 0;
  v_wallet   public.reward_wallets%rowtype;
begin
  for v_customer in
    select distinct customer_id from public.reward_ledger
     where kind in ('earn', 'bonus') and expires_at is not null and expires_at <= p_now
  loop
    select coalesce(sum(coins), 0) into v_due from public.reward_ledger
     where customer_id = v_customer.customer_id and kind in ('earn', 'bonus')
       and expires_at is not null and expires_at <= p_now;
    select coalesce(sum(case when kind = 'redeem_return' then -coins else coins end), 0) into v_used from public.reward_ledger
     where customer_id = v_customer.customer_id and kind in ('expire', 'redeem', 'redeem_return', 'adjust_debit', 'reversal');
    select * into v_wallet from public.reward_wallets where customer_id = v_customer.customer_id;
    v_lapse := least(v_due - v_used, greatest(v_wallet.available, 0));
    if v_lapse > 0 then
      perform public.post_reward_entry(v_customer.customer_id, 'expire', v_lapse,
        'Coins earned before ' || to_char(p_now, 'DD Mon YYYY') || ' expired',
        'expire:' || v_customer.customer_id || ':' || to_char(p_now, 'YYYY-MM-DD'));
      v_total := v_total + v_lapse;
    end if;
  end loop;
  return v_total;
end;
$$;

revoke all on function public.expire_reward_coins(timestamptz) from public, anon, authenticated;
grant execute on function public.expire_reward_coins(timestamptz) to service_role;

-- ── Taking the coins for an order ───────────────────────────────────────────
create or replace function public.apply_coin_redemption(p_order_id uuid, p_coins integer, p_discount_paise integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order    public.orders%rowtype;
  v_share    integer;
  v_merchant integer;
begin
  if p_coins is null or p_coins <= 0 then
    return;
  end if;
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.reward_funding_records where order_id = p_order_id) then
    return;  -- already applied (replay)
  end if;

  perform public.post_reward_entry(v_order.customer_id, 'redeem', p_coins, 'Used on order ' || v_order.order_number,
    'redeem:' || v_order.id, v_order.id, v_order.store_id);

  update public.orders set coins_redeemed = p_coins, coin_discount_paise = p_discount_paise where id = v_order.id;

  select coalesce(merchant_funded_percent, 0) into v_share from public.store_reward_participation where store_id = v_order.store_id;
  v_merchant := floor(p_discount_paise::numeric * coalesce(v_share, 0) / 100)::integer;
  insert into public.reward_funding_records (order_id, store_id, customer_id, coins, discount_paise, platform_paise, merchant_paise)
  values (v_order.id, v_order.store_id, v_order.customer_id, p_coins, p_discount_paise, p_discount_paise - v_merchant, v_merchant);
end;
$$;

revoke all on function public.apply_coin_redemption(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.apply_coin_redemption(uuid, integer, integer) to service_role;

-- One shop: create the order, then take the coins — one transaction.
create or replace function public.create_order_with_coins(payload jsonb, p_coins integer, p_coin_discount_paise integer)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_result jsonb;
begin
  v_result := public.create_order(payload);
  if not coalesce((v_result ->> 'replayed')::boolean, false) then
    perform public.apply_coin_redemption((v_result ->> 'order_id')::uuid, p_coins, p_coin_discount_paise);
  end if;
  return v_result;
end;
$$;

revoke all on function public.create_order_with_coins(jsonb, integer, integer) from public, anon, authenticated;
-- Restated: only the server may create orders (the 0023 rule), however it is reached.
revoke all on function public.create_order(jsonb) from public, anon, authenticated;
grant execute on function public.create_order_with_coins(jsonb, integer, integer) to service_role;

-- Several shops: p_coins is [{ "store_id", "coins", "discount_paise" }].
create or replace function public.create_checkout_group_with_coins(payload jsonb, p_coins jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_result jsonb;
  v_child  jsonb;
  v_coins  jsonb;
begin
  v_result := public.create_checkout_group(payload);
  if not coalesce((v_result ->> 'replayed')::boolean, false) then
    for v_child in select value from jsonb_array_elements(v_result -> 'orders')
    loop
      select value into v_coins from jsonb_array_elements(coalesce(p_coins, '[]'::jsonb))
       where value ->> 'store_id' = v_child ->> 'store_id' limit 1;
      if v_coins is not null then
        perform public.apply_coin_redemption((v_child ->> 'order_id')::uuid,
          (v_coins ->> 'coins')::integer, (v_coins ->> 'discount_paise')::integer);
      end if;
      v_coins := null;
    end loop;
  end if;
  return v_result;
end;
$$;

revoke all on function public.create_checkout_group_with_coins(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.create_checkout_group_with_coins(jsonb, jsonb) to service_role;

-- ── An order called off gives its coins back ────────────────────────────────
create or replace function public.return_redeemed_coins()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.coins_redeemed > 0 then
    perform public.post_reward_entry(new.customer_id, 'redeem_return', new.coins_redeemed,
      'Returned: order ' || new.order_number || ' ' || new.status::text, 'redeem_return:' || new.id, new.id, new.store_id);
    update public.reward_funding_records set status = 'reversed' where order_id = new.id;
  end if;
  return null;
end;
$$;

drop trigger if exists orders_return_redeemed_coins on public.orders;
create trigger orders_return_redeemed_coins
  after update of status on public.orders
  for each row
  when (old.status is distinct from new.status and new.status in ('cancelled', 'rejected'))
  execute function public.return_redeemed_coins();
