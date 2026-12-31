-- 0070_merchant_payouts.sql
-- Paying shops. Customers pay CPSE online; CPSE owes each shop its share and
-- sends it on through a payout partner (RazorpayX), because the gateway's own
-- automatic split is not available to us.
--
--   completed online order ─▶ merchant_order_payables (the sums, once)
--                          └▶ merchant_payable_entries (the ledger) ─▶ balance
--   the balance at midnight ─▶ merchant_payouts (debited at once) ─▶ partner
--   a payout that fails or comes back ─▶ a new credit line; nothing is edited
--
-- Each kind of money is its own line: what the customer paid for goods, the
-- discounts CPSE pays for, the delivery fee, CPSE's commission, and the tax on it.
--
-- Settling is daily: orders completed before midnight in India are due at that
-- midnight, and the job sends them then. Money that becomes due by day (a
-- correction, an account approved late) goes with the next run.
--
-- `live` separates real money from test money (the mock and test keys) on every
-- row. The two never mix: a test payment can never become a real transfer.
--
-- Cash and khata orders are not here: the shop already has that money.
-- Bank account numbers are never stored: only the partner's reference and the
-- last digits. Payouts start switched off (merchant_payout_settings).
--
-- Restates delete_store (0043). Re-runnable.

set lock_timeout = '5s';

-- ── Rules ───────────────────────────────────────────────────────────────────
create table if not exists public.merchant_payout_settings (
  id                smallint primary key default 1,
  is_enabled        boolean not null default false,
  -- Orders completed before this are never counted. Set when first switched on.
  starts_at         timestamptz,
  -- Hundredths of a percent: 250 = 2.5%.
  commission_bps    integer not null default 0,
  -- Tax CPSE charges on its commission: 1800 = 18%.
  commission_tax_bps integer not null default 1800,
  -- Whole days to wait after that midnight.
  hold_days         integer not null default 0,
  min_payout_paise  integer not null default 10000,
  updated_by        uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint merchant_payout_settings_one check (id = 1),
  constraint merchant_payout_settings_commission check (commission_bps between 0 and 5000),
  constraint merchant_payout_settings_tax check (commission_tax_bps between 0 and 5000),
  constraint merchant_payout_settings_hold check (hold_days between 0 and 30),
  constraint merchant_payout_settings_min check (min_payout_paise between 100 and 10000000),
  constraint merchant_payout_settings_started check (not is_enabled or starts_at is not null)
);
insert into public.merchant_payout_settings (id) values (1) on conflict (id) do nothing;

create table if not exists public.merchant_payout_terms (
  store_id        uuid primary key references public.stores (id) on delete cascade,
  -- Null: the platform's commission.
  commission_bps  integer,
  is_paused       boolean not null default false,
  pause_reason    text,
  updated_by      uuid,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint merchant_payout_terms_commission check (commission_bps is null or commission_bps between 0 and 5000),
  constraint merchant_payout_terms_reason check (not is_paused or char_length(coalesce(pause_reason, '')) between 3 and 300)
);

-- ── Where a shop is paid ────────────────────────────────────────────────────
create table if not exists public.merchant_payout_accounts (
  id                uuid primary key default gen_random_uuid(),
  store_id          uuid not null references public.stores (id) on delete restrict,
  live              boolean not null,
  provider          text not null,
  kind              text not null,
  holder_name       text not null,
  -- All that is kept of the account: 'XXXX1234' or 'ra***@okaxis'.
  masked            text not null,
  ifsc              text,
  contact_ref       text not null,
  fund_account_ref  text not null,
  status            text not null default 'pending',
  reject_reason     text,
  decided_by        uuid,
  decided_at        timestamptz,
  created_by        uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint merchant_payout_accounts_provider check (provider in ('mock', 'razorpayx')),
  constraint merchant_payout_accounts_kind check (kind in ('bank', 'upi')),
  constraint merchant_payout_accounts_ifsc check ((kind = 'bank') = (ifsc is not null)),
  constraint merchant_payout_accounts_status check (status in ('pending', 'approved', 'rejected', 'replaced')),
  constraint merchant_payout_accounts_masked check (char_length(masked) between 3 and 60)
);
create unique index if not exists merchant_payout_accounts_one_approved
  on public.merchant_payout_accounts (store_id, live) where status = 'approved';
create unique index if not exists merchant_payout_accounts_one_pending
  on public.merchant_payout_accounts (store_id, live) where status = 'pending';
create index if not exists merchant_payout_accounts_store_idx on public.merchant_payout_accounts (store_id, created_at desc);

-- ── Payouts ─────────────────────────────────────────────────────────────────
create table if not exists public.merchant_payouts (
  -- Also the partner's idempotency key and reference.
  id                   uuid primary key default gen_random_uuid(),
  store_id             uuid not null references public.stores (id) on delete restrict,
  account_id           uuid not null references public.merchant_payout_accounts (id) on delete restrict,
  live                 boolean not null,
  provider             text not null,
  amount_paise         integer not null,
  -- queued: decided here, not yet accepted by the partner.
  status               text not null default 'queued',
  -- The partner's own word for it, e.g. 'queued' while its account is short of money.
  provider_status      text,
  provider_payout_ref  text,
  -- CPSE's own account the money was drawn from, so a lost payout is looked for there.
  debit_ref            text,
  -- True once the partner may have received it. Only then is a refusal not proof that nothing was sent.
  maybe_sent           boolean not null default false,
  -- The bank's transaction number.
  utr                  text,
  failure_reason       text,
  -- Set when the partner contradicts a final state; a person has to look.
  review_note          text,
  source               text not null default 'system',
  requested_by         uuid,
  attempts             integer not null default 0,
  last_attempt_at      timestamptz,
  last_checked_at      timestamptz,
  paid_at              timestamptz,
  failed_at            timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint merchant_payouts_provider check (provider in ('mock', 'razorpayx')),
  constraint merchant_payouts_amount check (amount_paise >= 100),
  constraint merchant_payouts_status check (status in ('queued', 'processing', 'paid', 'failed', 'reversed')),
  constraint merchant_payouts_source check (source in ('system', 'admin')),
  constraint merchant_payouts_paid_time check (status <> 'paid' or paid_at is not null),
  constraint merchant_payouts_failed_time check (status not in ('failed', 'reversed') or failed_at is not null)
);
-- One transfer on its way per shop, so the same money is never sent twice.
create unique index if not exists merchant_payouts_one_open
  on public.merchant_payouts (store_id, live) where status in ('queued', 'processing');
create unique index if not exists merchant_payouts_ref_key
  on public.merchant_payouts (provider, provider_payout_ref) where provider_payout_ref is not null;
create index if not exists merchant_payouts_store_idx on public.merchant_payouts (store_id, live, created_at desc);
create index if not exists merchant_payouts_account_idx on public.merchant_payouts (account_id);
create index if not exists merchant_payouts_status_idx on public.merchant_payouts (status, live, created_at desc);

-- ── The ledger and its balance ──────────────────────────────────────────────
create table if not exists public.merchant_payable_balances (
  store_id       uuid not null references public.stores (id) on delete restrict,
  live           boolean not null,
  -- Everything owed, including money still inside its hold. Below zero after a correction.
  balance_paise  integer not null default 0,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  primary key (store_id, live)
);

create table if not exists public.merchant_payable_entries (
  id                   uuid primary key default gen_random_uuid(),
  store_id             uuid not null references public.stores (id) on delete restrict,
  live                 boolean not null,
  kind                 text not null,
  amount_paise         integer not null,
  balance_after_paise  integer not null,
  order_id             uuid references public.orders (id) on delete restrict,
  payout_id            uuid references public.merchant_payouts (id) on delete restrict,
  -- When it may be paid out.
  available_at         timestamptz not null default now(),
  note                 text,
  idempotency_key      text not null,
  recorded_by          uuid,
  created_at           timestamptz not null default now(),
  constraint merchant_payable_entries_kind check (kind in
    ('order_sale', 'platform_discount', 'delivery_fee', 'commission', 'commission_tax', 'adjustment', 'payout', 'payout_returned')),
  constraint merchant_payable_entries_sign check (case
    when kind in ('order_sale', 'platform_discount', 'delivery_fee', 'payout_returned') then amount_paise > 0
    when kind in ('commission', 'commission_tax', 'payout') then amount_paise < 0
    else amount_paise <> 0 end),
  constraint merchant_payable_entries_refs check (case
    when kind in ('payout', 'payout_returned') then payout_id is not null and order_id is null
    when kind = 'adjustment' then payout_id is null and char_length(coalesce(note, '')) >= 3
    else order_id is not null and payout_id is null end)
);
create unique index if not exists merchant_payable_entries_key on public.merchant_payable_entries (idempotency_key);
create index if not exists merchant_payable_entries_store_idx on public.merchant_payable_entries (store_id, live, created_at desc, id);
create index if not exists merchant_payable_entries_hold_idx on public.merchant_payable_entries (store_id, live, available_at);
create index if not exists merchant_payable_entries_order_idx on public.merchant_payable_entries (order_id) where order_id is not null;
create index if not exists merchant_payable_entries_payout_idx on public.merchant_payable_entries (payout_id) where payout_id is not null;

-- How one order's share was worked out, as it was at that moment.
create table if not exists public.merchant_order_payables (
  order_id                 uuid primary key references public.orders (id) on delete restrict,
  store_id                 uuid not null references public.stores (id) on delete restrict,
  live                     boolean not null,
  -- What the customer paid for the goods, tax included.
  sale_paise               integer not null,
  -- Discounts CPSE pays for: its own coupons, and its part of coins.
  platform_discount_paise  integer not null,
  -- The delivery fee, when the shop delivered.
  delivery_paise           integer not null,
  commission_base_paise    integer not null,
  commission_bps           integer not null,
  commission_paise         integer not null,
  commission_tax_bps       integer not null,
  commission_tax_paise     integer not null,
  net_paise                integer not null,
  created_at               timestamptz not null default now(),
  constraint merchant_order_payables_amounts check (sale_paise >= 0 and platform_discount_paise >= 0 and delivery_paise >= 0
    and commission_base_paise >= 0 and commission_paise >= 0 and commission_tax_paise >= 0),
  constraint merchant_order_payables_net check (net_paise = sale_paise + platform_discount_paise + delivery_paise - commission_paise - commission_tax_paise)
);
create index if not exists merchant_order_payables_store_idx on public.merchant_order_payables (store_id, created_at desc);

-- A finished order whose share could not be worked out, and why. It is tried
-- again every few hours until it can be, or until an admin settles it by hand.
create table if not exists public.merchant_payable_holds (
  order_id       uuid primary key references public.orders (id) on delete cascade,
  store_id       uuid not null references public.stores (id) on delete cascade,
  reason         text not null,
  -- The rules when it was first held, used if it is counted later.
  commission_bps integer not null,
  commission_tax_bps integer not null,
  hold_days      integer not null,
  tries          integer not null default 1,
  last_tried_at  timestamptz not null default now(),
  -- Set by an admin: never counted by the job again.
  settled_at     timestamptz,
  settled_by     uuid,
  settled_note   text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint merchant_payable_holds_settled check (settled_at is null or char_length(coalesce(settled_note, '')) >= 3)
);
create index if not exists merchant_payable_holds_open_idx on public.merchant_payable_holds (created_at) where settled_at is null;
create index if not exists merchant_payable_holds_store_idx on public.merchant_payable_holds (store_id);

create index if not exists orders_online_completed_idx on public.orders (completed_at)
  where status = 'completed' and payment_method = 'online';

-- Written only by the server (RLS on, no policies).
alter table public.merchant_payout_settings enable row level security;
alter table public.merchant_payout_terms enable row level security;
alter table public.merchant_payout_accounts enable row level security;
alter table public.merchant_payouts enable row level security;
alter table public.merchant_payable_balances enable row level security;
alter table public.merchant_payable_entries enable row level security;
alter table public.merchant_order_payables enable row level security;
alter table public.merchant_payable_holds enable row level security;

drop trigger if exists merchant_payout_settings_set_updated_at on public.merchant_payout_settings;
create trigger merchant_payout_settings_set_updated_at before update on public.merchant_payout_settings
  for each row execute function public.set_updated_at();
drop trigger if exists merchant_payout_terms_set_updated_at on public.merchant_payout_terms;
create trigger merchant_payout_terms_set_updated_at before update on public.merchant_payout_terms
  for each row execute function public.set_updated_at();
drop trigger if exists merchant_payout_accounts_set_updated_at on public.merchant_payout_accounts;
create trigger merchant_payout_accounts_set_updated_at before update on public.merchant_payout_accounts
  for each row execute function public.set_updated_at();
drop trigger if exists merchant_payouts_set_updated_at on public.merchant_payouts;
create trigger merchant_payouts_set_updated_at before update on public.merchant_payouts
  for each row execute function public.set_updated_at();
drop trigger if exists merchant_payable_balances_set_updated_at on public.merchant_payable_balances;
create trigger merchant_payable_balances_set_updated_at before update on public.merchant_payable_balances
  for each row execute function public.set_updated_at();
drop trigger if exists merchant_payable_holds_set_updated_at on public.merchant_payable_holds;
create trigger merchant_payable_holds_set_updated_at before update on public.merchant_payable_holds
  for each row execute function public.set_updated_at();

-- ── History stays history ───────────────────────────────────────────────────
-- Test rows may go with a deleted store; real money's never.
create or replace function public.merchant_money_is_permanent()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' and not old.live and current_setting('cpse.deleting_store', true) = 'on' then
    return old;
  end if;
  -- A payout moves through its states; what it is never changes.
  if tg_op = 'UPDATE' and tg_table_name = 'merchant_payouts' then
    if (new.id, new.store_id, new.account_id, new.live, new.provider, new.amount_paise, new.created_at)
       is not distinct from (old.id, old.store_id, old.account_id, old.live, old.provider, old.amount_paise, old.created_at) then
      return new;
    end if;
  end if;
  raise exception '% rows are permanent', tg_table_name using errcode = 'check_violation';
end;
$$;
revoke all on function public.merchant_money_is_permanent() from public, anon, authenticated;

do $$
declare
  t text;
begin
  foreach t in array array['merchant_payable_entries', 'merchant_order_payables', 'merchant_payouts']
  loop
    execute format('drop trigger if exists %I on public.%I', t || '_permanent', t);
    execute format('create trigger %I before update or delete on public.%I for each row execute function public.merchant_money_is_permanent()', t || '_permanent', t);
  end loop;
end $$;

-- ── The one writer of the ledger ────────────────────────────────────────────
-- Locks the balance, writes the line and moves the balance together. The same
-- key again changes nothing and returns the first line.
create or replace function public.post_merchant_payable(
  p_store_id uuid, p_live boolean, p_kind text, p_amount_paise bigint, p_key text,
  p_order_id uuid default null, p_payout_id uuid default null, p_available_at timestamptz default null,
  p_note text default null, p_recorded_by uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_first    public.merchant_payable_entries%rowtype;
  v_balance  bigint;
  v_id       uuid;
begin
  if coalesce(p_key, '') = '' then
    raise exception 'A payable line needs a key.' using errcode = 'invalid_parameter_value';
  end if;
  -- The store before anything else, as delete_store does.
  perform 1 from public.stores where id = p_store_id for key share;
  insert into public.merchant_payable_balances (store_id, live) values (p_store_id, p_live) on conflict do nothing;
  select balance_paise into v_balance from public.merchant_payable_balances
   where store_id = p_store_id and live = p_live for update;

  select * into v_first from public.merchant_payable_entries where idempotency_key = p_key;
  if found then
    if (v_first.store_id, v_first.live, v_first.kind, v_first.amount_paise) is distinct from (p_store_id, p_live, p_kind, p_amount_paise) then
      raise exception 'KEY_REUSED' using errcode = 'P0001';
    end if;
    return v_first.id;
  end if;

  update public.merchant_payable_balances set balance_paise = v_balance + p_amount_paise
   where store_id = p_store_id and live = p_live;
  insert into public.merchant_payable_entries (store_id, live, kind, amount_paise, balance_after_paise, order_id, payout_id,
    available_at, note, idempotency_key, recorded_by, created_at)
  values (p_store_id, p_live, p_kind, p_amount_paise, v_balance + p_amount_paise, p_order_id, p_payout_id,
    greatest(coalesce(p_available_at, clock_timestamp()), clock_timestamp()), p_note, p_key, p_recorded_by, clock_timestamp())
  returning id into v_id;
  return v_id;
end;
$$;

-- What may be paid out now: the balance without the lines still held.
create or replace function public.merchant_available_paise(p_store_id uuid, p_live boolean)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select balance_paise from public.merchant_payable_balances where store_id = p_store_id and live = p_live), 0)
       - coalesce((select sum(amount_paise) from public.merchant_payable_entries
                    where store_id = p_store_id and live = p_live and available_at > clock_timestamp()), 0)::bigint;
$$;

-- ── Working out an order's share ────────────────────────────────────────────
--   -> accrued | exists | not_eligible | held:<why>
create or replace function public.accrue_merchant_order(p_order_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_set       public.merchant_payout_settings%rowtype;
  v_order     public.orders%rowtype;
  v_payment   public.payments%rowtype;
  v_raw       jsonb;
  v_live      boolean;
  v_refunded  bigint;
  v_coupon    integer := 0;
  v_waived    integer := 0;
  v_coins     integer := 0;
  v_cpse      boolean;
  v_sale      integer;
  v_platform  integer;
  v_delivery  integer;
  v_base      integer;
  v_bps       integer;
  v_fee       integer;
  v_tax_bps   integer;
  v_tax       integer;
  v_from      timestamptz;
begin
  select * into v_set from public.merchant_payout_settings where id = 1;
  perform 1 from public.stores where id = (select store_id from public.orders where id = p_order_id) for key share;
  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_set.starts_at is null or v_order.status <> 'completed' or v_order.payment_method <> 'online'
     or v_order.payment_status <> 'paid' or v_order.completed_at is null or v_order.completed_at < v_set.starts_at then
    return 'not_eligible';
  end if;
  -- Locked, so an admin settling it at this moment and this count cannot both happen.
  perform 1 from public.merchant_payable_holds where order_id = v_order.id for update;
  if exists (select 1 from public.merchant_payable_holds where order_id = v_order.id and settled_at is not null) then
    return 'not_eligible';
  end if;
  if exists (select 1 from public.merchant_order_payables where order_id = v_order.id) then
    return 'exists';
  end if;

  select * into v_payment from public.payments where order_id = v_order.id and status = 'paid' order by created_at desc limit 1;
  if not found then return 'held:no_payment'; end if;
  if v_payment.provider not in ('mock', 'razorpay') then return 'not_eligible'; end if;
  -- One payment for several shops: the gateway's answer is on the parent.
  select coalesce(parent.raw_payload, v_payment.raw_payload) into v_raw
    from (select 1) one left join public.payments parent on parent.id = v_payment.parent_payment_id;
  if v_payment.provider = 'razorpay' and coalesce(v_raw ->> 'live', '') not in ('true', 'false') then
    return 'held:mode_unknown';
  end if;
  v_live := v_payment.provider = 'razorpay' and v_raw ->> 'live' = 'true';

  -- Never owe a shop more than was taken for its order and kept.
  select coalesce(sum(amount_paise), 0) into v_refunded from public.refunds where payment_id = v_payment.id and status <> 'failed';
  v_refunded := v_payment.amount_paise - v_refunded; -- what was kept
  if v_refunded < v_order.total_paise then
    -- A substitute on a discounted order can put a little more tax on the order
    -- than was paid. The shop gets what was paid; anything larger needs a person.
    if v_order.total_paise - v_refunded > v_order.discount_paise or v_refunded < v_order.delivery_fee_paise then
      return 'held:paid_less';
    end if;
    v_order.total_paise := v_refunded;
  end if;

  select r.discount_paise, r.waived_delivery_paise into v_coupon, v_waived
    from public.coupon_redemptions r join public.coupons c on c.id = r.coupon_id
   where r.order_id = v_order.id and r.status = 'applied' and c.store_id is null;
  select platform_paise into v_coins from public.reward_funding_records where order_id = v_order.id and status <> 'reversed';
  -- CPSE keeps the fee when its rider or partner carried the order.
  v_cpse := exists (select 1 from public.delivery_requests where order_id = v_order.id and status not in ('cancelled', 'failed'));

  v_sale := v_order.total_paise - v_order.delivery_fee_paise;
  -- An order that shrank while packing can have less discount left than was given.
  v_platform := least(coalesce(v_coupon, 0) + coalesce(v_coins, 0), v_order.discount_paise);
  v_delivery := case when v_cpse or v_order.fulfilment_mode <> 'delivery' then 0
                     else v_order.delivery_fee_paise + coalesce(v_waived, 0) end;
  -- On the goods, before tax and delivery, after the shop's own discounts.
  v_base := v_order.subtotal_paise - v_order.discount_paise + v_platform;
  select coalesce((select commission_bps from public.merchant_payable_holds where order_id = v_order.id),
    (select commission_bps from public.merchant_payout_terms where store_id = v_order.store_id), v_set.commission_bps) into v_bps;
  select coalesce((select hold_days from public.merchant_payable_holds where order_id = v_order.id), v_set.hold_days) into v_set.hold_days;
  select coalesce((select commission_tax_bps from public.merchant_payable_holds where order_id = v_order.id), v_set.commission_tax_bps) into v_tax_bps;
  v_fee := ((v_base::bigint * v_bps + 5000) / 10000)::integer;
  v_tax := ((v_fee::bigint * v_tax_bps + 5000) / 10000)::integer;

  insert into public.merchant_order_payables (order_id, store_id, live, sale_paise, platform_discount_paise, delivery_paise,
    commission_base_paise, commission_bps, commission_paise, commission_tax_bps, commission_tax_paise, net_paise)
  values (v_order.id, v_order.store_id, v_live, v_sale, v_platform, v_delivery, v_base, v_bps, v_fee, v_tax_bps, v_tax,
    v_sale + v_platform + v_delivery - v_fee - v_tax);

  -- The first midnight in India after it was completed, and any extra days.
  v_from := (date_trunc('day', v_order.completed_at at time zone 'Asia/Kolkata') + make_interval(days => 1 + v_set.hold_days)) at time zone 'Asia/Kolkata';
  if v_sale > 0 then
    perform public.post_merchant_payable(v_order.store_id, v_live, 'order_sale', v_sale, 'order_sale:' || v_order.id, v_order.id, null, v_from);
  end if;
  if v_platform > 0 then
    perform public.post_merchant_payable(v_order.store_id, v_live, 'platform_discount', v_platform, 'platform_discount:' || v_order.id, v_order.id, null, v_from);
  end if;
  if v_delivery > 0 then
    perform public.post_merchant_payable(v_order.store_id, v_live, 'delivery_fee', v_delivery, 'delivery_fee:' || v_order.id, v_order.id, null, v_from);
  end if;
  if v_fee > 0 then
    perform public.post_merchant_payable(v_order.store_id, v_live, 'commission', -v_fee, 'commission:' || v_order.id, v_order.id, null, v_from);
  end if;
  if v_tax > 0 then
    perform public.post_merchant_payable(v_order.store_id, v_live, 'commission_tax', -v_tax, 'commission_tax:' || v_order.id, v_order.id, null, v_from);
  end if;
  return 'accrued';
end;
$$;

-- Every completed online order not counted yet, oldest first. One that cannot
-- be counted does not stop the others.
create or replace function public.accrue_merchant_payables(p_limit integer default 100)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids      uuid[];
  v_id       uuid;
  v_store    uuid;
  v_result   text;
  v_bps      integer;
  v_tax_bps  integer;
  v_days     integer;
  v_accrued  integer := 0;
  v_held     integer := 0;
begin
  select array_agg(id order by completed_at) into v_ids from (
    select o.id, o.completed_at from public.orders o, public.merchant_payout_settings s
     where s.id = 1 and s.starts_at is not null
       and o.status = 'completed' and o.payment_method = 'online' and o.payment_status = 'paid' and o.completed_at >= s.starts_at
       and not exists (select 1 from public.merchant_order_payables p where p.order_id = o.id)
       -- A held order must not stand in front of the ones that can be counted.
       and not exists (select 1 from public.merchant_payable_holds h
                        where h.order_id = o.id and (h.settled_at is not null or h.last_tried_at > now() - interval '6 hours'))
     order by o.completed_at limit p_limit) due;
  if v_ids is null then return jsonb_build_object('seen', 0, 'accrued', 0, 'held', 0); end if;
  -- Stores first, in one order: the order delete_store locks in.
  perform 1 from public.stores where id in (select store_id from public.orders where id = any (v_ids)) order by id for key share;

  foreach v_id in array v_ids loop
    begin
      v_result := public.accrue_merchant_order(v_id);
    exception
      -- Someone else was busy with it: the next run tries again.
      when deadlock_detected or serialization_failure or lock_not_available then v_result := 'busy';
      when others then
      v_result := 'held:error_' || sqlstate;
    end;
    if v_result = 'accrued' then
      v_accrued := v_accrued + 1;
      delete from public.merchant_payable_holds where order_id = v_id;
    elsif v_result like 'held:%' then
      v_held := v_held + 1;
      select o.store_id, coalesce(t.commission_bps, s.commission_bps), s.commission_tax_bps, s.hold_days into v_store, v_bps, v_tax_bps, v_days
        from public.orders o join public.merchant_payout_settings s on s.id = 1
        left join public.merchant_payout_terms t on t.store_id = o.store_id where o.id = v_id;
      insert into public.merchant_payable_holds (order_id, store_id, reason, commission_bps, commission_tax_bps, hold_days)
      values (v_id, v_store, substr(v_result, 6), v_bps, v_tax_bps, v_days)
      on conflict (order_id) do update set reason = excluded.reason, tries = merchant_payable_holds.tries + 1, last_tried_at = now();
    end if;
  end loop;
  return jsonb_build_object('seen', cardinality(v_ids), 'accrued', v_accrued, 'held', v_held);
end;
$$;

-- An admin has dealt with a held order: the job leaves it alone from now on.
-- Money owed for it, if any, is added as a correction.   -> done | not_found
create or replace function public.settle_merchant_payable_hold(p_order_id uuid, p_by uuid, p_note text)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.merchant_payable_holds set settled_at = now(), settled_by = p_by, settled_note = p_note
   where order_id = p_order_id and settled_at is null;
  return case when found then 'done' else 'not_found' end;
end;
$$;

-- ── Starting a payout ───────────────────────────────────────────────────────
-- Takes the money off the balance in the same step that creates the payout.
-- 'system' obeys the daily and minimum rules and never retries a failed
-- transfer to the same account by itself. 'admin' must name the amount it saw.
create or replace function public.create_merchant_payout(
  p_store_id uuid, p_live boolean, p_provider text, p_source text default 'system',
  p_requested_by uuid default null, p_expected_paise bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_set      public.merchant_payout_settings%rowtype;
  v_terms    public.merchant_payout_terms%rowtype;
  v_account  public.merchant_payout_accounts%rowtype;
  v_last     public.merchant_payouts%rowtype;
  v_amount   bigint;
  v_id       uuid;
begin
  select * into v_set from public.merchant_payout_settings where id = 1;
  if not v_set.is_enabled then return jsonb_build_object('result', 'switched_off'); end if;

  perform 1 from public.stores where id = p_store_id for key share;
  -- The same lock the ledger takes, so nothing moves while this decides.
  perform 1 from public.merchant_payable_balances where store_id = p_store_id and live = p_live for update;
  if not found then return jsonb_build_object('result', 'nothing_due'); end if;

  select * into v_terms from public.merchant_payout_terms where store_id = p_store_id;
  if coalesce(v_terms.is_paused, false) then return jsonb_build_object('result', 'paused'); end if;
  if exists (select 1 from public.stores s join public.customers c on c.id = s.owner_id where s.id = p_store_id and c.suspended_at is not null) then
    return jsonb_build_object('result', 'suspended');
  end if;
  if exists (select 1 from public.merchant_payouts where store_id = p_store_id and live = p_live and status in ('queued', 'processing')) then
    return jsonb_build_object('result', 'already_open');
  end if;
  -- It may have been paid after all; paying again could pay twice.
  if exists (select 1 from public.merchant_payouts where store_id = p_store_id and live = p_live and review_note is not null) then
    return jsonb_build_object('result', 'needs_review');
  end if;
  select * into v_account from public.merchant_payout_accounts
   where store_id = p_store_id and live = p_live and provider = p_provider and status = 'approved' for update;
  if not found then return jsonb_build_object('result', 'no_account'); end if;

  v_amount := public.merchant_available_paise(p_store_id, p_live);
  if p_source = 'system' then
    select * into v_last from public.merchant_payouts where store_id = p_store_id and live = p_live order by created_at desc limit 1;
    if found and v_last.status in ('failed', 'reversed') and v_last.account_id = v_account.id then
      return jsonb_build_object('result', 'needs_attention');
    end if;
    if exists (select 1 from public.merchant_payouts where store_id = p_store_id and live = p_live and status = 'paid'
                and created_at >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') then
      return jsonb_build_object('result', 'paid_today');
    end if;
    if v_amount < v_set.min_payout_paise then return jsonb_build_object('result', 'nothing_due'); end if;
    -- One payout a day, so it waits until last night's orders are all counted;
    -- otherwise the ones left out would wait another day. Held orders do not count.
    if exists (select 1 from public.orders o
                where o.store_id = p_store_id and o.status = 'completed' and o.payment_method = 'online' and o.payment_status = 'paid'
                  and o.completed_at >= v_set.starts_at
                  and o.completed_at < date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'
                  and not exists (select 1 from public.merchant_order_payables p where p.order_id = o.id)
                  and not exists (select 1 from public.merchant_payable_holds h where h.order_id = o.id)
                  and not exists (select 1 from public.payments y where y.order_id = o.id and y.status = 'paid' and y.provider not in ('mock', 'razorpay'))) then
      return jsonb_build_object('result', 'not_counted_yet');
    end if;
  else
    if v_amount < 100 then return jsonb_build_object('result', 'nothing_due'); end if;
  end if;
  -- UPI carries at most 1 lakh rupees at a time; the rest follows next time.
  if v_account.kind = 'upi' then v_amount := least(v_amount, 10000000); end if;
  if p_source = 'admin' and v_amount is distinct from p_expected_paise then
    return jsonb_build_object('result', 'amount_changed', 'amount_paise', v_amount);
  end if;

  insert into public.merchant_payouts (store_id, account_id, live, provider, amount_paise, source, requested_by)
  values (p_store_id, v_account.id, p_live, p_provider, v_amount, p_source, p_requested_by)
  returning id into v_id;
  perform public.post_merchant_payable(p_store_id, p_live, 'payout', -v_amount, 'payout:' || v_id, null, v_id, null, null, p_requested_by);
  return jsonb_build_object('result', 'created', 'payout_id', v_id, 'amount_paise', v_amount);
end;
$$;

-- ── What the partner says ───────────────────────────────────────────────────
-- p_status: processing | paid | failed | reversed.
-- Money that comes back is credited again once, in the same step.
--   -> applied | ignored | conflict | not_found
create or replace function public.record_merchant_payout_update(
  p_payout_id uuid, p_status text, p_provider_status text default null, p_ref text default null,
  p_utr text default null, p_reason text default null
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payout  public.merchant_payouts%rowtype;
  v_next    text;
begin
  if p_status not in ('processing', 'paid', 'failed', 'reversed') then
    raise exception 'Unknown payout status %', p_status using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from public.stores where id = (select store_id from public.merchant_payouts where id = p_payout_id) for key share;
  select * into v_payout from public.merchant_payouts where id = p_payout_id for update;
  if not found then return 'not_found'; end if;

  if v_payout.status in ('failed', 'reversed') then
    -- We gave the money back to the balance, and the partner says it was paid, or
    -- says it has a payout we were told it had refused.
    if p_status = 'paid' or (p_status = 'processing' and v_payout.provider_payout_ref is null) then
      update public.merchant_payouts
         set provider_payout_ref = coalesce(provider_payout_ref, p_ref), utr = coalesce(p_utr, utr), review_note = coalesce(review_note, 'The payout partner has this payout after we recorded that it did not go through. Check with them whether it was paid.')
       where id = v_payout.id;
      return 'conflict';
    end if;
    return 'ignored';
  end if;
  if v_payout.status = 'paid' and p_status in ('processing', 'failed') then return 'ignored'; end if;

  v_next := case when p_status = 'reversed' and v_payout.status <> 'paid' then 'failed' else p_status end;
  update public.merchant_payouts
     set status = v_next,
         provider_status = coalesce(p_provider_status, provider_status),
         provider_payout_ref = coalesce(provider_payout_ref, p_ref),
         utr = coalesce(p_utr, utr),
         review_note = null, -- the partner has answered
         failure_reason = case when v_next in ('failed', 'reversed') then left(coalesce(nullif(p_reason, ''), 'The transfer did not go through.'), 300) else null end,
         paid_at = case when v_next = 'paid' then coalesce(paid_at, now()) else paid_at end,
         failed_at = case when v_next in ('failed', 'reversed') then now() else null end
   where id = v_payout.id;

  if v_next in ('failed', 'reversed') then
    perform public.post_merchant_payable(v_payout.store_id, v_payout.live, 'payout_returned', v_payout.amount_paise,
      -- Numbered: a payout confirmed as paid after a review can still come back.
      'payout_returned:' || v_payout.id || ':' || (select count(*) from public.merchant_payable_entries where payout_id = v_payout.id and kind = 'payout_returned'),
      null, v_payout.id);
  end if;
  return case when v_next = v_payout.status then 'ignored' else 'applied' end;
end;
$$;

-- A person has asked the partner about a contradicted payout. If it was paid
-- after all, the money given back to the balance is taken off again here, so
-- it cannot be sent a second time. One still waiting to be accepted has its
-- money off the balance already: 'not paid' gives it back.   -> done | not_found
create or replace function public.resolve_merchant_payout_review(p_payout_id uuid, p_was_paid boolean, p_by uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payout public.merchant_payouts%rowtype;
begin
  perform 1 from public.stores where id = (select store_id from public.merchant_payouts where id = p_payout_id) for key share;
  select * into v_payout from public.merchant_payouts where id = p_payout_id for update;
  if not found or v_payout.review_note is null then return 'not_found'; end if;
  if v_payout.status = 'queued' and not p_was_paid then
    perform public.record_merchant_payout_update(v_payout.id, 'failed', null, null, null, 'The payout partner never received it.');
    return 'done';
  end if;
  if p_was_paid and v_payout.status in ('failed', 'reversed') then
    perform public.post_merchant_payable(v_payout.store_id, v_payout.live, 'payout', -v_payout.amount_paise,
      'payout_confirmed:' || v_payout.id || ':' || (select count(*) from public.merchant_payable_entries where payout_id = v_payout.id and kind = 'payout_returned'),
      null, v_payout.id, null, 'Paid after all', p_by);
  end if;
  if p_was_paid then
    update public.merchant_payouts set status = 'paid', paid_at = coalesce(paid_at, now()), failed_at = null, failure_reason = null, review_note = null
     where id = v_payout.id;
  else
    update public.merchant_payouts set review_note = null where id = v_payout.id;
  end if;
  return 'done';
end;
$$;

-- ── Payout accounts ─────────────────────────────────────────────────────────
-- A new account waits for an admin; the approved one keeps being used until then.
create or replace function public.save_merchant_payout_account(
  p_store_id uuid, p_live boolean, p_provider text, p_kind text, p_holder_name text, p_masked text, p_ifsc text,
  p_contact_ref text, p_fund_account_ref text, p_created_by uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  perform 1 from public.stores where id = p_store_id for no key update;
  update public.merchant_payout_accounts set status = 'replaced'
   where store_id = p_store_id and live = p_live and status = 'pending';
  insert into public.merchant_payout_accounts (store_id, live, provider, kind, holder_name, masked, ifsc, contact_ref, fund_account_ref, created_by)
  values (p_store_id, p_live, p_provider, p_kind, p_holder_name, p_masked, p_ifsc, p_contact_ref, p_fund_account_ref, p_created_by)
  returning id into v_id;
  return v_id;
end;
$$;

--   -> done | not_found | already_decided
create or replace function public.decide_merchant_payout_account(p_account_id uuid, p_approve boolean, p_by uuid, p_reason text default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.merchant_payout_accounts%rowtype;
begin
  select * into v_row from public.merchant_payout_accounts where id = p_account_id;
  if not found then return 'not_found'; end if;
  perform 1 from public.stores where id = v_row.store_id for no key update;
  select * into v_row from public.merchant_payout_accounts where id = p_account_id for update;
  if v_row.status <> 'pending' then return 'already_decided'; end if;
  if p_approve then
    update public.merchant_payout_accounts set status = 'replaced'
     where store_id = v_row.store_id and live = v_row.live and status = 'approved';
  end if;
  update public.merchant_payout_accounts
     set status = case when p_approve then 'approved' else 'rejected' end,
         reject_reason = case when p_approve then null else p_reason end, decided_by = p_by, decided_at = now()
   where id = p_account_id;
  return 'done';
end;
$$;

-- ── Admin: every shop with money, an account or terms ───────────────────────
create or replace function public.merchant_payout_shops(p_live boolean, p_filter text default 'all', p_search text default null,
  p_limit integer default 20, p_offset integer default 0)
returns table (
  store_id uuid, store_name text, city text, balance_paise bigint, available_paise bigint,
  approved_account text, pending_account_id uuid, is_paused boolean, commission_bps integer,
  open_payout_paise bigint, last_status text, last_at timestamptz, needs_attention boolean, total_count bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with shops as (
    select s.id, s.name, s.city, coalesce(b.balance_paise, 0) as balance,
           case when b.store_id is null then 0 else public.merchant_available_paise(s.id, p_live) end as available,
           ok.masked, ok.id as ok_id, wait.id as pending_id, coalesce(t.is_paused, false) as paused, t.commission_bps as bps,
           (select p.amount_paise from public.merchant_payouts p where p.store_id = s.id and p.live = p_live and p.status in ('queued', 'processing')) as open_paise,
           last.status as last_status, last.created_at as last_at, last.account_id as last_account,
           exists (select 1 from public.merchant_payouts p where p.store_id = s.id and p.live = p_live and p.review_note is not null) as review
      from public.stores s
      left join public.merchant_payable_balances b on b.store_id = s.id and b.live = p_live
      left join public.merchant_payout_accounts ok on ok.store_id = s.id and ok.live = p_live and ok.status = 'approved'
      left join public.merchant_payout_accounts wait on wait.store_id = s.id and wait.live = p_live and wait.status = 'pending'
      left join public.merchant_payout_terms t on t.store_id = s.id
      left join lateral (select p.status, p.created_at, p.account_id from public.merchant_payouts p
                          where p.store_id = s.id and p.live = p_live order by p.created_at desc limit 1) last on true
     where (b.store_id is not null or ok.id is not null or wait.id is not null or t.store_id is not null)
       and (p_search is null or position(lower(p_search) in lower(s.name)) > 0)
  ), marked as (
    select shops.*, (review or (last_status in ('failed', 'reversed') and last_account is not distinct from ok_id)) as attention from shops
  )
  select id, name, city, balance, available, masked, pending_id, paused, bps, open_paise, last_status, last_at, attention, count(*) over ()
    from marked
   where case p_filter when 'approve' then pending_id is not null when 'attention' then attention
                       when 'no_account' then ok_id is null and pending_id is null and balance > 0
                       when 'due' then available > 0 when 'paused' then paused else true end
   order by attention desc, (pending_id is not null) desc, balance desc, name, id
   limit p_limit offset p_offset;
$$;

create or replace function public.merchant_payout_totals(p_live boolean)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'owed_paise', coalesce((select sum(balance_paise) from public.merchant_payable_balances where live = p_live and balance_paise > 0), 0),
    'overpaid_paise', coalesce((select -sum(balance_paise) from public.merchant_payable_balances where live = p_live and balance_paise < 0), 0),
    'on_the_way_paise', coalesce((select sum(amount_paise) from public.merchant_payouts where live = p_live and status in ('queued', 'processing')), 0),
    'paid_30_days_paise', coalesce((select sum(amount_paise) from public.merchant_payouts where live = p_live and status = 'paid' and paid_at >= now() - interval '30 days'), 0),
    'commission_30_days_paise', coalesce((select sum(commission_paise) from public.merchant_order_payables where live = p_live and created_at >= now() - interval '30 days'), 0),
    'commission_tax_30_days_paise', coalesce((select sum(commission_tax_paise) from public.merchant_order_payables where live = p_live and created_at >= now() - interval '30 days'), 0),
    'held_orders', (select count(*) from public.merchant_payable_holds where settled_at is null),
    'accounts_waiting', (select count(*) from public.merchant_payout_accounts where live = p_live and status = 'pending'),
    'needs_attention', (
      select count(*) from (
        select distinct on (p.store_id) p.store_id, p.status, p.account_id from public.merchant_payouts p where p.live = p_live order by p.store_id, p.created_at desc
      ) last
      where (last.status in ('failed', 'reversed') and exists (select 1 from public.merchant_payout_accounts a where a.id = last.account_id and a.status = 'approved'))
         or exists (select 1 from public.merchant_payouts r where r.store_id = last.store_id and r.live = p_live and r.review_note is not null)
    ));
$$;

revoke all on function public.post_merchant_payable(uuid, boolean, text, bigint, text, uuid, uuid, timestamptz, text, uuid) from public, anon, authenticated;
grant execute on function public.post_merchant_payable(uuid, boolean, text, bigint, text, uuid, uuid, timestamptz, text, uuid) to service_role;
revoke all on function public.merchant_available_paise(uuid, boolean) from public, anon, authenticated;
grant execute on function public.merchant_available_paise(uuid, boolean) to service_role;
revoke all on function public.accrue_merchant_order(uuid) from public, anon, authenticated;
grant execute on function public.accrue_merchant_order(uuid) to service_role;
revoke all on function public.accrue_merchant_payables(integer) from public, anon, authenticated;
grant execute on function public.accrue_merchant_payables(integer) to service_role;
revoke all on function public.create_merchant_payout(uuid, boolean, text, text, uuid, bigint) from public, anon, authenticated;
grant execute on function public.create_merchant_payout(uuid, boolean, text, text, uuid, bigint) to service_role;
revoke all on function public.record_merchant_payout_update(uuid, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.record_merchant_payout_update(uuid, text, text, text, text, text) to service_role;
revoke all on function public.save_merchant_payout_account(uuid, boolean, text, text, text, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.save_merchant_payout_account(uuid, boolean, text, text, text, text, text, text, text, uuid) to service_role;
revoke all on function public.decide_merchant_payout_account(uuid, boolean, uuid, text) from public, anon, authenticated;
grant execute on function public.decide_merchant_payout_account(uuid, boolean, uuid, text) to service_role;
revoke all on function public.merchant_payout_shops(boolean, text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.merchant_payout_shops(boolean, text, text, integer, integer) to service_role;
revoke all on function public.merchant_payout_totals(boolean) from public, anon, authenticated;
grant execute on function public.merchant_payout_totals(boolean) to service_role;
revoke all on function public.resolve_merchant_payout_review(uuid, boolean, uuid) from public, anon, authenticated;
grant execute on function public.resolve_merchant_payout_review(uuid, boolean, uuid) to service_role;
revoke all on function public.settle_merchant_payable_hold(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.settle_merchant_payable_hold(uuid, uuid, text) to service_role;

-- ── Lists that gain values ──────────────────────────────────────────────────
-- Adds to whatever each list holds now (the 0065 pattern). A later migration
-- that writes one of these lists out in full must keep these values.
do $$
declare
  v_check  record;
  v_values text[];
begin
  for v_check in
    select * from (values
      ('admin_actions', 'admin_actions_action', 'action', array['payout_settings_changed', 'payout_terms_changed', 'payout_account_approved',
        'payout_account_rejected', 'merchant_payout_started', 'merchant_payable_adjusted', 'merchant_payout_reviewed', 'payable_hold_settled']),
      ('merchant_notifications', 'merchant_notifications_type_known', 'type', array['payout_update']),
      ('payment_webhook_events', 'payment_webhook_events_provider', 'provider', array['razorpayx'])
    ) as t(tbl, name, col, added)
  loop
    select array_agg(distinct m[1]) into v_values
      from pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''', 'g') m
     where c.conname = v_check.name and c.conrelid = ('public.' || v_check.tbl)::regclass;
    if v_values is null then
      raise exception 'Constraint % is missing; apply the earlier migrations first.', v_check.name;
    end if;
    if not v_values @> v_check.added then
      select array_agg(distinct v) into v_values from unnest(v_values || v_check.added) v;
      execute format('alter table public.%I drop constraint %I', v_check.tbl, v_check.name);
      execute format('alter table public.%I add constraint %I check (%I in (%s))', v_check.tbl, v_check.name, v_check.col,
        (select string_agg(quote_literal(v), ', ' order by v) from unnest(v_values) v));
    end if;
  end loop;
end $$;

-- ── delete_store learns about payouts ───────────────────────────────────────
-- A shop CPSE has owed real money to keeps its records and cannot be deleted.
create or replace function public.delete_store(p_store_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform 1 from stores where id = p_store_id for update;
  if not found then
    raise exception 'STORE_NOT_FOUND' using errcode = 'P0002';
  end if;
  if exists (select 1 from orders where store_id = p_store_id and status not in ('completed', 'cancelled', 'rejected')) then
    raise exception 'ORDERS_IN_PROGRESS' using errcode = 'P0001';
  end if;
  if exists (select 1 from refunds where store_id = p_store_id and status in ('initiated', 'processing')) then
    raise exception 'REFUNDS_IN_PROGRESS' using errcode = 'P0001';
  end if;
  if exists (select 1 from merchant_payable_entries where store_id = p_store_id and live)
     or exists (select 1 from merchant_payouts where store_id = p_store_id and live)
     or exists (select 1 from merchant_order_payables where store_id = p_store_id and live)
     -- Finished and paid with real money, or perhaps so, but not counted yet.
     or exists (
       select 1 from orders o
         join merchant_payout_settings s on s.id = 1 and o.completed_at >= s.starts_at
         join payments p on p.order_id = o.id and p.status = 'paid' and p.provider = 'razorpay'
         left join payments parent on parent.id = p.parent_payment_id
        where o.store_id = p_store_id and o.status = 'completed' and o.payment_method = 'online' and o.payment_status = 'paid'
          and coalesce(coalesce(parent.raw_payload, p.raw_payload) ->> 'live', '') <> 'false'
          and not exists (select 1 from merchant_order_payables m where m.order_id = o.id)
          and not exists (select 1 from merchant_payable_holds h where h.order_id = o.id and h.settled_at is not null)) then
    raise exception 'PAYOUT_HISTORY' using errcode = 'P0001';
  end if;

  perform set_config('cpse.deleting_store', 'on', true);

  delete from merchant_payable_entries where store_id = p_store_id;
  delete from merchant_order_payables where store_id = p_store_id;
  delete from merchant_payouts where store_id = p_store_id;
  delete from merchant_payable_balances where store_id = p_store_id;
  delete from merchant_payout_accounts where store_id = p_store_id;

  update refunds set khata_transaction_id = null where store_id = p_store_id;
  delete from khata_transactions t using khata_accounts a
   where a.id = t.account_id and a.store_id = p_store_id and t.refund_id is not null;
  delete from refunds where store_id = p_store_id;
  delete from order_substitutions where store_id = p_store_id;
  delete from khata_accounts where store_id = p_store_id;
  delete from inventory_ledger where store_id = p_store_id;
  delete from sales where store_id = p_store_id;
  delete from orders where store_id = p_store_id;
  delete from stores where id = p_store_id;

  perform set_config('cpse.deleting_store', 'off', true);
end;
$$;

revoke all on function public.delete_store(uuid) from public, anon, authenticated;
grant execute on function public.delete_store(uuid) to service_role;

reset lock_timeout;
