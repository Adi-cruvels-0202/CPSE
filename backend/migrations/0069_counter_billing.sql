-- 0069_counter_billing.sql
-- The counter bill, start to finish:
--   1. a line typed in by hand, for an item with no barcode (sale_items already
--      allows no product; the function now does too, and moves no stock for it);
--   2. money received, one row per payment (sale_payments, append-only), so a
--      customer may pay part now and the rest later, by another method;
--   3. what is still owed on each bill (sales.paid_paise, sales.balance_paise).
-- Bills from before this file were always paid in full, and are recorded so.
-- A payment entered by mistake is undone by a second row with the same amount,
-- negative (reverse_sale_payment); nothing is edited or removed.
--
-- Re-runnable. Run it at a quiet time: it locks `sales` while it runs, and a
-- counter sale made at that moment may fail once and work when tried again. If
-- it reports a deadlock or a lock timeout, nothing was changed: run it again.
-- Do not run 0033 again after this file: it would bring back the old create_sale.

set lock_timeout = '5s';

create table if not exists public.sale_payments (
  id               uuid primary key default gen_random_uuid(),
  store_id         uuid not null references public.stores (id) on delete cascade,
  sale_id          uuid not null references public.sales (id) on delete cascade,
  amount_paise     integer not null,
  payment_method   text not null,
  idempotency_key  text,
  -- Set on a row that undoes an earlier payment; once per payment.
  reverses_id      uuid references public.sale_payments (id) on delete cascade,
  -- Who took it. No foreign key: the row must outlive the account, unchanged.
  recorded_by_id   uuid,
  created_at       timestamptz not null default now(),
  constraint sale_payments_amount_sign check ((reverses_id is null and amount_paise > 0) or (reverses_id is not null and amount_paise < 0)),
  constraint sale_payments_method check (payment_method in ('cash', 'upi', 'card', 'other'))
);

create index if not exists sale_payments_store_time_idx on public.sale_payments (store_id, created_at);
create index if not exists sale_payments_sale_id_idx on public.sale_payments (sale_id);
create unique index if not exists sale_payments_idempotency_key
  on public.sale_payments (sale_id, idempotency_key) where idempotency_key is not null;

create unique index if not exists sale_payments_reverses_id_key on public.sale_payments (reverses_id);

-- Written only by the server (RLS on, no policies).
alter table public.sale_payments enable row level security;

-- Never edited or removed, except with the whole store (delete_store).
create or replace function public.reject_sale_payment_change()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' and current_setting('cpse.deleting_store', true) = 'on' then
    return old;
  end if;
  raise exception 'sale_payments rows are permanent';
end;
$$;

revoke all on function public.reject_sale_payment_change() from public, anon, authenticated;

drop trigger if exists sale_payments_permanent on public.sale_payments;
create trigger sale_payments_permanent before update or delete on public.sale_payments
  for each row execute function public.reject_sale_payment_change();

alter table public.sales add column if not exists paid_paise integer;
-- What the till asked for, hashed: the same key with a different bill is
-- refused instead of answered with the first one.
alter table public.sales add column if not exists request_hash text;

-- create_sale (0033) with typed-in lines and part payment. The payload is the
-- same, plus paid_paise (missing = paid in full); an item without a variant_id
-- is a typed-in line. Returns { sale_id, replayed }. Raises
-- 'INSUFFICIENT_STOCK:<name>:<available>' or 'VARIANT_NOT_FOUND'.
create or replace function public.record_counter_sale(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_store_id   uuid := (payload ->> 'store_id')::uuid;
  v_key        text := nullif(payload ->> 'idempotency_key', '');
  v_total      integer := (payload ->> 'total_paise')::integer;
  v_paid       integer := coalesce((payload ->> 'paid_paise')::integer, (payload ->> 'total_paise')::integer);
  v_sale_id    uuid;
  v_invoice    integer;
  v_item       jsonb;
  v_variant_id uuid;
  v_quantity   integer;
  v_product_id uuid;
  v_tracked    boolean;
  v_on_hand    integer;
  v_reserved   integer;
begin
  -- The store row is locked first, so the same key sent twice at once waits
  -- here and then finds the first sale.
  perform 1 from public.stores where id = v_store_id for no key update;

  if v_key is not null then
    select id into v_sale_id from public.sales where store_id = v_store_id and idempotency_key = v_key;
    if found then
      return jsonb_build_object('sale_id', v_sale_id, 'replayed', true);
    end if;
  end if;

  update public.stores
     set next_invoice_number = next_invoice_number + 1
   where id = v_store_id
   returning next_invoice_number - 1 into v_invoice;

  insert into public.sales (
    store_id, invoice_number, idempotency_key, payment_method,
    customer_name, customer_phone, notes,
    subtotal_paise, discount_paise, tax_paise, total_paise, paid_paise, request_hash, performed_by
  ) values (
    v_store_id,
    'INV-' || lpad(v_invoice::text, 6, '0'),
    v_key,
    payload ->> 'payment_method',
    nullif(payload ->> 'customer_name', ''),
    nullif(payload ->> 'customer_phone', ''),
    nullif(payload ->> 'notes', ''),
    (payload ->> 'subtotal_paise')::integer,
    (payload ->> 'discount_paise')::integer,
    (payload ->> 'tax_paise')::integer,
    v_total,
    v_paid,
    payload ->> 'request_hash',
    (payload ->> 'merchant_id')::uuid
  )
  returning id into v_sale_id;

  if v_paid > 0 then
    insert into public.sale_payments (store_id, sale_id, amount_paise, payment_method, recorded_by_id)
    values (v_store_id, v_sale_id, v_paid, payload ->> 'payment_method', (payload ->> 'merchant_id')::uuid);
  end if;

  -- Variant order, so two sales sharing variants lock them in the same order.
  for v_item in
    select value from jsonb_array_elements(payload -> 'items') order by value ->> 'variant_id' nulls last
  loop
    v_variant_id := nullif(v_item ->> 'variant_id', '')::uuid;
    v_quantity   := (v_item ->> 'quantity')::integer;
    v_product_id := null;
    v_tracked    := false;

    if v_variant_id is not null then
      select v.product_id, p.track_inventory, v.quantity_on_hand, v.reserved_quantity
        into v_product_id, v_tracked, v_on_hand, v_reserved
        from public.product_variants v
        join public.products p on p.id = v.product_id
       where v.id = v_variant_id and p.store_id = v_store_id
         for update of v;

      if not found then
        raise exception 'VARIANT_NOT_FOUND' using errcode = 'P0002';
      end if;

      if v_tracked and v_on_hand - v_reserved < v_quantity then
        raise exception 'INSUFFICIENT_STOCK:%:%', v_item ->> 'product_name', v_on_hand - v_reserved
          using errcode = 'P0001';
      end if;
    end if;

    insert into public.sale_items (
      sale_id, product_id, variant_id, product_name, variant_name, sku,
      quantity, unit_price_paise, tax_percent, tax_paise, line_total_paise
    ) values (
      v_sale_id, v_product_id, v_variant_id,
      v_item ->> 'product_name',
      nullif(v_item ->> 'variant_name', ''),
      nullif(v_item ->> 'sku', ''),
      v_quantity,
      (v_item ->> 'unit_price_paise')::integer,
      coalesce((v_item ->> 'tax_percent')::numeric, 0),
      coalesce((v_item ->> 'tax_paise')::integer, 0),
      (v_item ->> 'line_total_paise')::integer
    );

    if v_tracked then
      update public.product_variants
         set quantity_on_hand = quantity_on_hand - v_quantity
       where id = v_variant_id
       returning quantity_on_hand, reserved_quantity into v_on_hand, v_reserved;

      insert into public.inventory_ledger (
        store_id, product_id, variant_id, movement_type,
        on_hand_change, reserved_change, on_hand_after, reserved_after,
        reference_type, reference_id, performed_by_type, performed_by_id
      ) values (
        v_store_id, v_product_id, v_variant_id, 'sale',
        -v_quantity, 0, v_on_hand, v_reserved,
        'sale', v_sale_id, 'merchant', (payload ->> 'merchant_id')::uuid
      );
    end if;
  end loop;

  return jsonb_build_object('sale_id', v_sale_id, 'replayed', false);
end;
$$;

revoke all on function public.record_counter_sale(jsonb) from public, anon, authenticated;
grant execute on function public.record_counter_sale(jsonb) to service_role;

-- The old name, for a server that has not been updated yet.
create or replace function public.create_sale(payload jsonb)
returns jsonb
language sql
security definer
set search_path = public
as $$ select public.record_counter_sale(payload) $$;

revoke all on function public.create_sale(jsonb) from public, anon, authenticated;
grant execute on function public.create_sale(jsonb) to service_role;

-- The only way money is added to a bill later. One locked step.
--   -> { result: not_found | key_reused | nothing_owed | too_much | recorded | replayed, balance_paise }
create or replace function public.record_sale_payment(
  p_store_id uuid, p_sale_id uuid, p_amount_paise integer, p_method text, p_key text, p_recorded_by uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_balance integer;
  v_first   public.sale_payments;
begin
  if nullif(p_key, '') is null then
    raise exception 'IDEMPOTENCY_KEY_REQUIRED' using errcode = '22023';
  end if;
  select total_paise - paid_paise into v_balance from public.sales
   where id = p_sale_id and store_id = p_store_id for update;
  if not found then
    return jsonb_build_object('result', 'not_found');
  end if;
  select * into v_first from public.sale_payments where sale_id = p_sale_id and idempotency_key = p_key;
  if found then
    return jsonb_build_object(
      'result', case when v_first.amount_paise = p_amount_paise and v_first.payment_method = p_method then 'replayed' else 'key_reused' end,
      'balance_paise', v_balance);
  end if;
  if v_balance <= 0 then
    return jsonb_build_object('result', 'nothing_owed', 'balance_paise', 0);
  end if;
  if p_amount_paise > v_balance then
    return jsonb_build_object('result', 'too_much', 'balance_paise', v_balance);
  end if;

  insert into public.sale_payments (store_id, sale_id, amount_paise, payment_method, idempotency_key, recorded_by_id)
  values (p_store_id, p_sale_id, p_amount_paise, p_method, p_key, p_recorded_by);
  update public.sales set paid_paise = paid_paise + p_amount_paise where id = p_sale_id;
  return jsonb_build_object('result', 'recorded', 'balance_paise', v_balance - p_amount_paise);
end;
$$;

revoke all on function public.record_sale_payment(uuid, uuid, integer, text, text, uuid) from public, anon, authenticated;
grant execute on function public.record_sale_payment(uuid, uuid, integer, text, text, uuid) to service_role;

-- Undoes one payment entered by mistake: the money is owed again. Asking twice
-- undoes it once.  -> { result: not_found | reversed | replayed }
create or replace function public.reverse_sale_payment(
  p_store_id uuid, p_sale_id uuid, p_payment_id uuid, p_recorded_by uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payment public.sale_payments;
begin
  perform 1 from public.sales where id = p_sale_id and store_id = p_store_id for update;
  if not found then
    return jsonb_build_object('result', 'not_found');
  end if;
  select * into v_payment from public.sale_payments
   where id = p_payment_id and sale_id = p_sale_id and reverses_id is null;
  if not found then
    return jsonb_build_object('result', 'not_found');
  end if;
  if exists (select 1 from public.sale_payments where reverses_id = p_payment_id) then
    return jsonb_build_object('result', 'replayed');
  end if;
  insert into public.sale_payments (store_id, sale_id, amount_paise, payment_method, reverses_id, recorded_by_id)
  values (p_store_id, p_sale_id, -v_payment.amount_paise, v_payment.payment_method, p_payment_id, p_recorded_by);
  update public.sales set paid_paise = paid_paise - v_payment.amount_paise where id = p_sale_id;
  return jsonb_build_object('result', 'reversed');
end;
$$;

revoke all on function public.reverse_sale_payment(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.reverse_sale_payment(uuid, uuid, uuid, uuid) to service_role;

-- ── Bills from before this file: paid in full, when they were rung up ───────
-- After the functions, so a sale made meanwhile already sets paid_paise.
-- One statement, so no bill can be marked paid without its payment row.
with filled as (
  update public.sales set paid_paise = total_paise where paid_paise is null
  returning id, store_id, total_paise, payment_method, performed_by, created_at
)
insert into public.sale_payments (store_id, sale_id, amount_paise, payment_method, recorded_by_id, created_at)
select store_id, id, total_paise, payment_method, performed_by, created_at from filled where total_paise > 0;
alter table public.sales alter column paid_paise set not null;

do $$ begin
  alter table public.sales add constraint sales_paid_within_total check (paid_paise between 0 and total_paise);
exception when duplicate_object then null; end $$;

alter table public.sales add column if not exists balance_paise integer generated always as (total_paise - paid_paise) stored;
create index if not exists sales_store_due_idx on public.sales (store_id, created_at desc) where balance_paise > 0;

reset lock_timeout;
