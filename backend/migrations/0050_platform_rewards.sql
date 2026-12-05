-- 0050 — platform rewards: a CPSE coin wallet for every customer.
--
-- Delivery Network & Rewards spec, section 2 (Feature A wallet, B earning
-- rules, G ledger). Phase 1: earning, pending → available, expiry, refund
-- reversals and admin adjustments. Redemption (checkout, Hubble vouchers)
-- is Phase 2 and adds to this; the kinds it will use are reserved here.
--
-- Platform coins are separate from each shop's own loyalty points (0042):
-- those stay shop-funded and shop-specific; coins are platform-owned and
-- work across every shop.
--
-- Rules, as in 0042's points ledger:
--   * reward_ledger is append-only. Every change is a new row with a reason.
--   * reward_wallets holds the balances and is written only by
--     post_reward_entry(), under a row lock, from the same transaction.
--   * Every entry has a unique idempotency key, so a replayed event can never
--     credit twice.
--
-- Idempotent.

-- ── Settings (one row) ─────────────────────────────────────────────────────
create table if not exists public.reward_settings (
  id                        boolean primary key default true,
  is_active                 boolean not null default false,
  -- Coins for every full ₹100 of eligible spend (items after discounts;
  -- not delivery, not tax).
  earn_coins_per_100        integer not null default 2,
  -- What one coin is worth when redeemed (Phase 2), in paise. 20 → 100 coins = ₹20.
  coin_value_paise          integer not null default 20,
  min_order_paise_to_earn   integer not null default 0,
  max_coins_per_order       integer,
  first_order_bonus         integer not null default 20,
  milestone_orders          integer,
  milestone_bonus           integer not null default 0,
  -- Earned coins wait this many days (the return window) before they can be
  -- used; 0 = usable at once.
  pending_days              integer not null default 0,
  expiry_days               integer,
  -- Shop types whose orders do not earn (stores.shop_category values).
  excluded_shop_categories  text[] not null default '{}',
  updated_by                uuid references public.platform_admins (id) on delete set null,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  constraint reward_settings_singleton check (id),
  constraint reward_settings_earn check (earn_coins_per_100 between 0 and 1000),
  constraint reward_settings_value check (coin_value_paise between 1 and 100000),
  constraint reward_settings_min_order check (min_order_paise_to_earn >= 0),
  constraint reward_settings_max_per_order check (max_coins_per_order is null or max_coins_per_order between 1 and 1000000),
  constraint reward_settings_first_bonus check (first_order_bonus between 0 and 100000),
  constraint reward_settings_milestone check (
    (milestone_orders is null and milestone_bonus = 0)
    or (milestone_orders between 2 and 1000 and milestone_bonus between 1 and 100000)
  ),
  constraint reward_settings_pending check (pending_days between 0 and 90),
  constraint reward_settings_expiry check (expiry_days is null or expiry_days between 30 and 3650)
);

insert into public.reward_settings (id) values (true) on conflict (id) do nothing;

create index if not exists reward_settings_updated_by_idx on public.reward_settings (updated_by);

drop trigger if exists reward_settings_set_updated_at on public.reward_settings;
create trigger reward_settings_set_updated_at before update on public.reward_settings
  for each row execute function public.set_updated_at();

alter table public.reward_settings enable row level security;

-- ── Wallets ─────────────────────────────────────────────────────────────────
create table if not exists public.reward_wallets (
  customer_id                  uuid primary key references public.customers (id) on delete cascade,
  -- Usable now. May go below zero only when coins already spent are taken
  -- back after a refund; nothing can be redeemed until it is positive again.
  available                    integer not null default 0,
  -- Earned, waiting for the return window (pending_days).
  pending                      integer not null default 0,
  -- Held for a redemption in progress (Phase 2).
  reserved                     integer not null default 0,
  lifetime_earned              integer not null default 0,
  lifetime_redeemed            integer not null default 0,
  lifetime_expired             integer not null default 0,
  redemption_suspended_at      timestamptz,
  redemption_suspended_reason  text,
  created_at                   timestamptz not null default now(),
  updated_at                   timestamptz not null default now(),
  constraint reward_wallets_pending_nonneg check (pending >= 0),
  constraint reward_wallets_reserved_nonneg check (reserved >= 0),
  constraint reward_wallets_lifetimes_nonneg check (lifetime_redeemed >= 0 and lifetime_expired >= 0),
  constraint reward_wallets_suspension check ((redemption_suspended_at is null) = (redemption_suspended_reason is null))
);

drop trigger if exists reward_wallets_set_updated_at on public.reward_wallets;
create trigger reward_wallets_set_updated_at before update on public.reward_wallets
  for each row execute function public.set_updated_at();

alter table public.reward_wallets enable row level security;
drop policy if exists reward_wallets_select_own on public.reward_wallets;
create policy reward_wallets_select_own on public.reward_wallets
  for select to authenticated using (customer_id = (select auth.uid()));

-- ── Ledger ──────────────────────────────────────────────────────────────────
create table if not exists public.reward_ledger (
  id                  uuid primary key default gen_random_uuid(),
  customer_id         uuid not null references public.customers (id) on delete cascade,
  kind                text not null,
  -- Always positive; the kind says which way it moves.
  coins               integer not null,
  available_after     integer not null,
  pending_after       integer not null,
  order_id            uuid references public.orders (id) on delete set null,
  store_id            uuid references public.stores (id) on delete set null,
  -- For earn: the eligible spend it was worked out from (for proportional reversal).
  basis_paise         integer,
  reference_entry_id  uuid references public.reward_ledger (id) on delete set null,
  reason              text not null,
  idempotency_key     text not null,
  -- Earn/bonus: when the coins become usable, and when they lapse.
  available_at        timestamptz,
  expires_at          timestamptz,
  created_by_type     text not null default 'system',
  created_by_id       uuid,
  created_at          timestamptz not null default now(),
  constraint reward_ledger_kind check (kind in (
    'earn', 'bonus', 'mature', 'reversal', 'expire', 'adjust_credit', 'adjust_debit',
    -- Phase 2 (checkout and voucher redemption):
    'reserve', 'release', 'redeem'
  )),
  constraint reward_ledger_coins_positive check (coins between 1 and 100000000),
  constraint reward_ledger_reason_len check (char_length(reason) between 1 and 300),
  constraint reward_ledger_key_len check (char_length(idempotency_key) between 1 and 200),
  constraint reward_ledger_actor check (created_by_type in ('system', 'admin')),
  constraint reward_ledger_admin_actor check ((created_by_type = 'admin') = (created_by_id is not null))
);

create unique index if not exists reward_ledger_idempotency_key on public.reward_ledger (idempotency_key);
create index if not exists reward_ledger_customer_idx on public.reward_ledger (customer_id, created_at desc);
create index if not exists reward_ledger_order_idx on public.reward_ledger (order_id);
create index if not exists reward_ledger_store_idx on public.reward_ledger (store_id);
create index if not exists reward_ledger_reference_idx on public.reward_ledger (reference_entry_id);
create index if not exists reward_ledger_pending_idx on public.reward_ledger (available_at)
  where kind in ('earn', 'bonus');

create or replace function public.reject_reward_ledger_change()
returns trigger
language plpgsql
as $$
begin
  raise exception 'reward_ledger rows are immutable; record a new entry instead';
end;
$$;

drop trigger if exists reward_ledger_immutable on public.reward_ledger;
create trigger reward_ledger_immutable before update or delete on public.reward_ledger
  for each row execute function public.reject_reward_ledger_change();

alter table public.reward_ledger enable row level security;
drop policy if exists reward_ledger_select_own on public.reward_ledger;
create policy reward_ledger_select_own on public.reward_ledger
  for select to authenticated using (customer_id = (select auth.uid()));

-- ── The single writer ───────────────────────────────────────────────────────
-- Locks the wallet, applies the entry to the right balances, refuses what
-- would break them, and records the ledger row. A key seen before returns
-- the earlier result and changes nothing.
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
         lifetime_expired = lifetime_expired + case when p_kind = 'expire' then p_coins else 0 end
   where customer_id = p_customer_id;

  return jsonb_build_object('entry_id', v_entry, 'replayed', false, 'available', v_available, 'pending', v_pending);
end;
$$;

revoke all on function public.post_reward_entry(uuid, text, integer, text, text, uuid, uuid, integer, uuid, timestamptz, timestamptz, text, uuid) from public, anon, authenticated;
grant execute on function public.post_reward_entry(uuid, text, integer, text, text, uuid, uuid, integer, uuid, timestamptz, timestamptz, text, uuid) to service_role;

-- ── Earning: when an order is completed ─────────────────────────────────────
-- Same moment the shop's own points are earned (0042), in the same
-- transaction as the status change. Cancelled and rejected orders never
-- reach here, so they never earn.
create or replace function public.earn_platform_coins()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rules     public.reward_settings%rowtype;
  v_category  text;
  v_eligible  integer;
  v_coins     integer;
  v_completed integer;
  v_avail_at  timestamptz;
  v_expires   timestamptz;
  v_total     integer := 0;
begin
  select * into v_rules from public.reward_settings where id;
  if not found or not v_rules.is_active then
    return null;
  end if;

  select shop_category::text into v_category from public.stores where id = new.store_id;
  if v_category is not null and v_category = any (v_rules.excluded_shop_categories) then
    return null;
  end if;

  v_avail_at := now() + make_interval(days => v_rules.pending_days);
  v_expires := case when v_rules.expiry_days is null then null else v_avail_at + make_interval(days => v_rules.expiry_days) end;

  v_eligible := greatest(new.subtotal_paise - new.discount_paise, 0);
  if v_eligible >= v_rules.min_order_paise_to_earn then
    v_coins := (v_eligible / 10000) * v_rules.earn_coins_per_100;
    if v_rules.max_coins_per_order is not null then v_coins := least(v_coins, v_rules.max_coins_per_order); end if;
    if v_coins > 0 then
      perform public.post_reward_entry(new.customer_id, 'earn', v_coins, 'Earned on order ' || new.order_number,
        'earn:' || new.id, new.id, new.store_id, v_eligible, null, v_avail_at, v_expires);
      v_total := v_total + v_coins;
    end if;
  end if;

  select count(*) into v_completed from public.orders where customer_id = new.customer_id and status = 'completed';

  if v_rules.first_order_bonus > 0 and v_completed = 1 then
    perform public.post_reward_entry(new.customer_id, 'bonus', v_rules.first_order_bonus, 'First order bonus',
      'bonus:first_order:' || new.customer_id, new.id, new.store_id, null, null, v_avail_at, v_expires);
    v_total := v_total + v_rules.first_order_bonus;
  end if;

  if v_rules.milestone_orders is not null and v_completed = v_rules.milestone_orders then
    perform public.post_reward_entry(new.customer_id, 'bonus', v_rules.milestone_bonus,
      'Bonus for ' || v_rules.milestone_orders || ' completed orders',
      'bonus:milestone:' || v_rules.milestone_orders || ':' || new.customer_id, new.id, new.store_id, null, null, v_avail_at, v_expires);
    v_total := v_total + v_rules.milestone_bonus;
  end if;

  if v_total > 0 then
    insert into public.notifications (customer_id, type, title, body, payload)
    values (new.customer_id, 'loyalty_updated',
      'You earned ' || v_total || ' CPSE coins',
      case when v_rules.pending_days > 0
        then 'From order ' || new.order_number || '. They can be used from ' || to_char(v_avail_at, 'DD Mon') || '.'
        else 'From order ' || new.order_number || '.' end,
      jsonb_build_object('kind', 'platform_coins', 'order_id', new.id, 'order_number', new.order_number, 'coins', v_total));
  end if;
  return null;
end;
$$;

drop trigger if exists orders_earn_platform_coins on public.orders;
create trigger orders_earn_platform_coins
  after update of status on public.orders
  for each row
  when (old.status is distinct from new.status and new.status = 'completed')
  execute function public.earn_platform_coins();

-- ── Reversal: money going back on an order that earned coins ────────────────
-- In proportion to what is refunded. Each credit on the order (earn and any
-- bonus) is reversed once per refund, keyed by refund.
create or replace function public.reverse_platform_coins()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order   public.orders%rowtype;
  v_paid    integer;
  v_credit  record;
  v_coins   integer;
begin
  select * into v_order from public.orders where id = new.order_id;
  if not found then
    return null;
  end if;
  -- What the customer paid for the order; the refund is a share of it.
  v_paid := greatest(v_order.total_paise, 1);

  for v_credit in
    select id, coins, kind from public.reward_ledger
     where order_id = new.order_id and kind in ('earn', 'bonus')
  loop
    -- A whole-order refund (cancellation kind) takes back everything; a
    -- partial one takes back its share, rounded up so no coin is kept for
    -- money that went back.
    v_coins := case when new.kind = 'cancellation' or new.amount_paise >= v_paid then v_credit.coins
                    else ceil(v_credit.coins::numeric * new.amount_paise / v_paid)::integer end;
    v_coins := least(v_coins, v_credit.coins - coalesce((
      select sum(coins) from public.reward_ledger where reference_entry_id = v_credit.id and kind = 'reversal'
    ), 0));
    if v_coins > 0 then
      perform public.post_reward_entry(v_order.customer_id, 'reversal', v_coins,
        'Refund on order ' || v_order.order_number, 'reversal:' || new.id || ':' || v_credit.id,
        v_order.id, v_order.store_id, null, v_credit.id);
    end if;
  end loop;
  return null;
end;
$$;

drop trigger if exists refunds_reverse_platform_coins on public.refunds;
create trigger refunds_reverse_platform_coins
  after insert on public.refunds
  for each row
  when (new.status is distinct from 'failed')
  execute function public.reverse_platform_coins();

-- ── Scheduled: pending → available, and expiry (FIFO) ───────────────────────
create or replace function public.mature_reward_coins(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row     record;
  v_count   integer := 0;
  v_pending integer;
  v_coins   integer;
begin
  for v_row in
    select e.id, e.customer_id, e.coins, e.order_id, e.store_id,
           e.coins - coalesce((select sum(r.coins) from public.reward_ledger r
                                where r.reference_entry_id = e.id and r.kind in ('reversal', 'mature')), 0) as left_pending
      from public.reward_ledger e
     where e.kind in ('earn', 'bonus') and e.available_at <= p_now and e.available_at > e.created_at
       and not exists (select 1 from public.reward_ledger m where m.reference_entry_id = e.id and m.kind = 'mature')
  loop
    -- Never more than the wallet still holds as pending (a reversal may
    -- already have taken some of it).
    select pending into v_pending from public.reward_wallets where customer_id = v_row.customer_id;
    v_coins := least(v_row.left_pending, coalesce(v_pending, 0));
    if v_coins > 0 then
      perform public.post_reward_entry(v_row.customer_id, 'mature', v_coins, 'Now ready to use',
        'mature:' || v_row.id, v_row.order_id, v_row.store_id, null, v_row.id);
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.mature_reward_coins(timestamptz) from public, anon, authenticated;
grant execute on function public.mature_reward_coins(timestamptz) to service_role;

-- Coins lapse oldest-first: whatever was earned with an expiry date that has
-- passed, less everything spent, expired or taken back since, expires now.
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
    select coalesce(sum(coins), 0) into v_used from public.reward_ledger
     where customer_id = v_customer.customer_id and kind in ('expire', 'redeem', 'adjust_debit', 'reversal');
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

-- ── Admin log: reward actions ───────────────────────────────────────────────
-- Every change to the rules and every manual wallet change is logged with who,
-- what and why (spec 2.8: "auditable and permission-controlled").
alter table public.admin_actions drop constraint if exists admin_actions_action;
alter table public.admin_actions add constraint admin_actions_action check (action in (
  'store_approved', 'store_rejected', 'store_verification_revoked', 'store_unpublished',
  'account_suspended', 'account_reinstated',
  'admin_added', 'admin_role_changed', 'admin_removed',
  'reward_settings_changed', 'reward_coins_credited', 'reward_coins_debited',
  'reward_redemption_suspended', 'reward_redemption_reinstated'
));
alter table public.admin_actions drop constraint if exists admin_actions_target_type;
alter table public.admin_actions add constraint admin_actions_target_type check (target_type in ('store', 'account', 'admin', 'settings'));
