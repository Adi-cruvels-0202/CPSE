-- 0062 — coins come back for the lines a shop could not pack.
--
-- An order can be paid partly with CPSE coins (0052). The coin discount is
-- spread over the lines that may take coins (0058). Until now, when the shop
-- marked a line unavailable (0049) or substituted it (0043), the order kept
-- its whole discount, coins included, and no coins went back.
--
-- Now:
--   * Each line keeps its share of the coin discount (order_items.coin_discount_paise),
--     written in the same transaction as the order from what checkout priced.
--   * When a line shrinks or is replaced, its removed share comes off the
--     order's discount and the matching coins go back to the wallet: one
--     locked ledger entry per change, keyed so a retry cannot repeat it.
--     A substitute takes no coins (the customer did not choose them for it).
--   * The order records what came back (coin_discount_returned_paise,
--     coins_returned); a later cancellation returns only what is left.
--   * The funding record (who pays the coin discount) shrinks to match.
--   * A substitute keeps the replaced line's coin share, up to its own price;
--     only the rest comes back. So a substitution never raises the total.
--   * Coins back = ceil(coins used × discount returned ÷ coin discount): the
--     customer never loses part of a coin (CPSE pays under one coin per
--     order), and it never exceeds what was used.
--   * A partly packed line is taxed after its remaining discount, as at
--     checkout (0049 taxed the full price).
--
-- The coupon and shop-points part of a discount is unchanged (it stays whole,
-- as before). Orders placed before this migration have no line shares, so
-- nothing changes for them.
--
-- Restates: create_order_with_coins, create_checkout_group_with_coins (0052),
-- mark_item_unavailable (0049), apply_substitution (0043),
-- return_redeemed_coins (0052). Re-runnable.

set lock_timeout = '5s';

-- ── Columns ─────────────────────────────────────────────────────────────────
alter table public.order_items add column if not exists coin_discount_paise integer not null default 0;
alter table public.orders add column if not exists coin_discount_returned_paise integer not null default 0;
alter table public.orders add column if not exists coins_returned integer not null default 0;
-- The split at redemption, kept so shrinking it never drifts with rounding.
alter table public.reward_funding_records add column if not exists original_discount_paise integer;
alter table public.reward_funding_records add column if not exists original_merchant_paise integer;

do $$
begin
  -- Added unchecked, then validated below, so the table is not locked while it is scanned.
  if not exists (select 1 from pg_constraint where conname = 'order_items_coin_discount' and conrelid = 'public.order_items'::regclass) then
    alter table public.order_items add constraint order_items_coin_discount check (coin_discount_paise >= 0) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_coins_returned' and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint orders_coins_returned check (
      coins_returned >= 0 and coins_returned <= coins_redeemed
      and coin_discount_returned_paise >= 0 and coin_discount_returned_paise <= coin_discount_paise) not valid;
  end if;
end $$;

alter table public.order_items validate constraint order_items_coin_discount;
alter table public.orders validate constraint orders_coins_returned;

-- ── Writing each line's share at checkout ───────────────────────────────────
-- p_items is the order payload's items; a line is one product + variant per
-- order (the cart's unique key). Shares are kept only if they add up to the
-- order's coin discount exactly; otherwise none are kept (and the order
-- behaves as before this migration).
create or replace function public.record_coin_shares(p_order_id uuid, p_items jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_sum   bigint;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.coin_discount_paise <= 0 or v_order.coin_discount_returned_paise > 0 then
    return;
  end if;
  -- Written once, at checkout: never reset shares that are already there.
  if exists (select 1 from public.order_items where order_id = v_order.id and coin_discount_paise > 0) then
    return;
  end if;
  select coalesce(sum(greatest(coalesce((value ->> 'coin_discount_paise')::integer, 0), 0)), 0) into v_sum
    from jsonb_array_elements(coalesce(p_items, '[]'::jsonb));
  if v_sum <> v_order.coin_discount_paise then
    raise warning 'record_coin_shares: shares % do not add up to % on order %', v_sum, v_order.coin_discount_paise, v_order.id;
    return;
  end if;
  update public.order_items oi
     set coin_discount_paise = greatest(coalesce((x.value ->> 'coin_discount_paise')::integer, 0), 0)
    from jsonb_array_elements(p_items) x
   where oi.order_id = v_order.id
     and oi.product_id = (x.value ->> 'product_id')::uuid
     and coalesce(oi.variant_id, '00000000-0000-0000-0000-000000000000'::uuid)
       = coalesce(nullif(x.value ->> 'variant_id', '')::uuid, '00000000-0000-0000-0000-000000000000'::uuid);
  -- Lines that did not match leave the total short: keep nothing then.
  select coalesce(sum(coin_discount_paise), 0) into v_sum from public.order_items where order_id = v_order.id;
  if v_sum <> v_order.coin_discount_paise then
    raise warning 'record_coin_shares: lines did not match on order %', v_order.id;
    update public.order_items set coin_discount_paise = 0 where order_id = v_order.id;
  end if;
end;
$$;

-- Only the functions in this file call it (they run as the owner).
revoke all on function public.record_coin_shares(uuid, jsonb) from public, anon, authenticated, service_role;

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
    perform public.record_coin_shares((v_result ->> 'order_id')::uuid, payload -> 'items');
  end if;
  return v_result;
end;
$$;

revoke all on function public.create_order_with_coins(jsonb, integer, integer) from public, anon, authenticated;
-- Restated: only the server may create orders (the 0023 rule), however it is reached.
revoke all on function public.create_order(jsonb) from public, anon, authenticated;
grant execute on function public.create_order_with_coins(jsonb, integer, integer) to service_role;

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
  v_items  jsonb;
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
        select value -> 'order' -> 'items' into v_items from jsonb_array_elements(payload -> 'orders')
         where value -> 'order' ->> 'store_id' = v_child ->> 'store_id' limit 1;
        perform public.record_coin_shares((v_child ->> 'order_id')::uuid, v_items);
      end if;
      v_coins := null;
      v_items := null;
    end loop;
  end if;
  return v_result;
end;
$$;

revoke all on function public.create_checkout_group_with_coins(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.create_checkout_group_with_coins(jsonb, jsonb) to service_role;

-- ── Giving a line's share back ──────────────────────────────────────────────
-- Called with the order row already locked. Sets the line's new share,
-- returns coins for the removed part, and returns the paise removed so the
-- caller takes them off the order's discount.
create or replace function public.return_coin_share(p_order_id uuid, p_item_id uuid, p_new_share integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order    public.orders%rowtype;
  v_share    integer;
  v_removed  integer;
  v_returned integer;
  v_target   integer;
  v_coins    integer;
  v_funding  public.reward_funding_records%rowtype;
  v_left     integer;
  v_merchant integer;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  select coin_discount_paise into v_share from public.order_items where id = p_item_id and order_id = p_order_id for update;
  if not found or coalesce(v_share, 0) <= 0 or v_order.coin_discount_paise <= 0 or v_order.coins_redeemed <= 0
     or v_order.status not in ('placed', 'accepted', 'preparing') then
    return 0;
  end if;
  v_removed := v_share - least(greatest(coalesce(p_new_share, 0), 0), v_share);
  -- Never more than is still out: what is returned is exactly what is recorded.
  v_removed := least(v_removed, v_order.coin_discount_paise - v_order.coin_discount_returned_paise);
  if v_removed <= 0 then
    return 0;
  end if;
  update public.order_items set coin_discount_paise = v_share - v_removed where id = p_item_id;

  v_returned := v_order.coin_discount_returned_paise + v_removed;
  v_target := ceil(v_order.coins_redeemed::numeric * v_returned / v_order.coin_discount_paise)::integer;
  v_coins := v_target - v_order.coins_returned;
  if v_coins > 0 then
    -- The key names the running total, which only grows: one entry per step.
    perform public.post_reward_entry(v_order.customer_id, 'redeem_return', v_coins,
      'Returned: item not packed, order ' || v_order.order_number,
      'redeem_return:' || v_order.id || ':' || v_target, v_order.id, v_order.store_id);
  end if;
  update public.orders
     set coin_discount_returned_paise = v_returned, coins_returned = greatest(v_target, coins_returned)
   where id = v_order.id;

  -- Who pays for the coin discount shrinks with it.
  select * into v_funding from public.reward_funding_records where order_id = v_order.id and status = 'pending' for update;
  if found then
    v_left := greatest(v_order.coin_discount_paise - v_returned, 0);
    -- From the split at redemption, so it never drifts with each step.
    v_merchant := case when coalesce(v_funding.original_discount_paise, v_funding.discount_paise) > 0
                       then floor(coalesce(v_funding.original_merchant_paise, v_funding.merchant_paise)::numeric * v_left
                                  / coalesce(v_funding.original_discount_paise, v_funding.discount_paise))::integer else 0 end;
    update public.reward_funding_records
       set original_discount_paise = coalesce(original_discount_paise, discount_paise),
           original_merchant_paise = coalesce(original_merchant_paise, merchant_paise),
           coins = greatest(v_order.coins_redeemed - greatest(v_target, v_order.coins_returned), 0),
           discount_paise = v_left, merchant_paise = v_merchant, platform_paise = v_left - v_merchant
     where id = v_funding.id;
  end if;
  return v_removed;
end;
$$;

-- Only the packing and substitution functions call it (they run as the owner).
revoke all on function public.return_coin_share(uuid, uuid, integer) from public, anon, authenticated, service_role;

-- ── A cancellation returns only what has not come back yet ──────────────────
create or replace function public.return_redeemed_coins()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_left integer;
begin
  v_left := new.coins_redeemed - coalesce(new.coins_returned, 0);
  if v_left > 0 then
    perform public.post_reward_entry(new.customer_id, 'redeem_return', v_left,
      'Returned: order ' || new.order_number || ' ' || new.status::text, 'redeem_return:' || new.id, new.id, new.store_id);
  end if;
  if new.coins_redeemed > 0 then
    update public.reward_funding_records set status = 'reversed' where order_id = new.id;
  end if;
  return null;
end;
$$;

-- ── Partial packing (0049), with the coin share given back ──────────────────
create or replace function public.mark_item_unavailable(p_store_id uuid, p_order_id uuid, p_item_id uuid, p_quantity_left integer)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order     public.orders%rowtype;
  v_item      public.order_items%rowtype;
  v_missing   integer;
  v_held      integer;
  v_release   integer;
  v_on_hand   integer;
  v_reserved  integer;
  v_line_sub  integer;
  v_line_tax  integer;
  v_subtotal  integer;
  v_tax       integer;
  v_discount  integer;
  v_new_total integer;
  v_left      integer;
  v_payment   public.payments%rowtype;
  v_refunded  integer;
  v_diff      integer;
  v_refund    uuid;
  v_account   uuid;
  v_txn       uuid;
  v_coin_back integer;
  v_line_disc integer;
begin
  select * into v_order from public.orders where id = p_order_id and store_id = p_store_id for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_order.status not in ('placed', 'accepted', 'preparing') then
    raise exception 'ORDER_LOCKED' using errcode = 'P0001';
  end if;

  select * into v_item from public.order_items where id = p_item_id and order_id = v_order.id for update;
  if not found or not v_item.is_active then
    raise exception 'ITEM_NOT_FOUND' using errcode = 'P0002';
  end if;
  if p_quantity_left is null or p_quantity_left < 0 or p_quantity_left >= v_item.quantity then
    raise exception 'BAD_QUANTITY' using errcode = 'P0001';
  end if;

  select coalesce(sum(quantity), 0) into v_left from public.order_items
   where order_id = v_order.id and is_active and id <> v_item.id;
  if v_left = 0 and p_quantity_left = 0 then
    raise exception 'NOTHING_LEFT' using errcode = 'P0001';
  end if;

  v_missing := v_item.quantity - p_quantity_left;

  if v_item.variant_id is not null then
    select coalesce(sum(reserved_change), 0) into v_held from public.inventory_ledger
     where reference_type = 'order' and reference_id = v_order.id and variant_id = v_item.variant_id;
    v_release := least(greatest(v_held, 0), v_missing);
    if v_release > 0 then
      update public.product_variants set reserved_quantity = reserved_quantity - v_release
       where id = v_item.variant_id returning quantity_on_hand, reserved_quantity into v_on_hand, v_reserved;
      insert into public.inventory_ledger (store_id, product_id, variant_id, movement_type, on_hand_change, reserved_change,
        on_hand_after, reserved_after, reference_type, reference_id, performed_by_type, notes)
      values (v_order.store_id, v_item.product_id, v_item.variant_id, 'order_released', 0, -v_release, v_on_hand, v_reserved,
        'order', v_order.id, 'system', 'Not available to pack');
    end if;
  end if;

  -- The coins on the missing part come back (before the line changes).
  v_coin_back := public.return_coin_share(v_order.id, v_item.id,
    floor(v_item.coin_discount_paise::numeric * p_quantity_left / v_item.quantity)::integer);

  if p_quantity_left = 0 then
    update public.order_items
       set is_active = false, unavailable_at = now(), ordered_quantity = coalesce(ordered_quantity, quantity)
     where id = v_item.id;
  else
    v_line_sub := v_item.unit_price_paise * p_quantity_left;
    v_line_disc := floor(coalesce(v_item.discount_paise, 0)::numeric * p_quantity_left / v_item.quantity)::integer;
    -- Taxed after the line's remaining discount, as checkout taxes it.
    v_line_tax := floor(((v_line_sub - v_line_disc) * round(v_item.tax_percent * 100) + 5000) / 10000);
    update public.order_items
       set ordered_quantity = coalesce(ordered_quantity, quantity), quantity = p_quantity_left,
           tax_paise = v_line_tax, line_total_paise = v_line_sub + v_line_tax, unavailable_at = now(),
           discount_paise = v_line_disc
     where id = v_item.id;
  end if;

  select coalesce(sum(unit_price_paise * quantity), 0), coalesce(sum(tax_paise), 0) into v_subtotal, v_tax
    from public.order_items where order_id = v_order.id and is_active;
  v_discount := least(greatest(v_order.discount_paise - v_coin_back, 0), v_subtotal);
  v_new_total := v_subtotal - v_discount + v_order.delivery_fee_paise + v_tax;

  update public.orders
     set subtotal_paise = v_subtotal, discount_paise = v_discount, tax_paise = v_tax, total_paise = v_new_total,
         items_changed_at = now()
   where id = v_order.id;

  select * into v_payment from public.payments where order_id = v_order.id and status = 'paid'
   order by created_at desc limit 1;
  if found then
    select coalesce(sum(amount_paise), 0) into v_refunded from public.refunds
     where payment_id = v_payment.id and status <> 'failed';
    v_diff := v_payment.amount_paise - v_refunded - v_new_total;
    if v_diff > 0 then
      insert into public.refunds (order_id, payment_id, store_id, customer_id, amount_paise, currency, method, provider,
        reason, initiated_by, kind)
      values (v_order.id, v_payment.id, v_order.store_id, v_order.customer_id, v_diff, v_payment.currency,
        case v_payment.provider when 'khata' then 'khata_credit' when 'cash' then 'cash' else 'provider' end,
        case when v_payment.provider in ('khata', 'cash') then null else v_payment.provider end,
        'Item not available', 'store', 'adjustment')
      returning id into v_refund;
      insert into public.refund_events (refund_id, from_status, to_status, source, note)
      values (v_refund, null, 'initiated', 'system', 'An item was not available');
      if v_payment.provider = 'khata' then
        select id into v_account from public.khata_accounts where customer_id = v_order.customer_id and store_id = v_order.store_id for update;
        insert into public.khata_transactions (account_id, type, amount_paise, description, order_id, entry_kind, recorded_by_type, refund_id)
        values (v_account, 'credit', v_diff, 'Item not available, order ' || v_order.order_number, v_order.id, 'refund_credit', 'system', v_refund)
        returning id into v_txn;
        update public.refunds set khata_transaction_id = v_txn where id = v_refund;
        perform public.record_refund_update(jsonb_build_object('refund_id', v_refund, 'to_status', 'refunded', 'source', 'system', 'note', 'Credited to khata'));
      end if;
    end if;
  end if;

  return jsonb_build_object(
    'order_id', v_order.id, 'item_id', v_item.id, 'missing', v_missing, 'quantity_left', p_quantity_left,
    'total_paise', v_new_total, 'previous_total_paise', v_order.total_paise, 'refund_id', v_refund,
    'coin_discount_returned_paise', v_coin_back
  );
end;
$$;

revoke all on function public.mark_item_unavailable(uuid, uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.mark_item_unavailable(uuid, uuid, uuid, integer) to service_role;

-- ── Substitution (0043), with the replaced line's coin share given back ─────
create or replace function public.apply_substitution(p_substitution_id uuid, p_actor text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sub       public.order_substitutions%rowtype;
  v_order     public.orders%rowtype;
  v_item      public.order_items%rowtype;
  v_product   record;
  v_held      integer;
  v_on_hand   integer;
  v_reserved  integer;
  v_new_item  uuid;
  v_line_sub  integer;
  v_line_tax  integer;
  v_subtotal  integer;
  v_tax       integer;
  v_discount  integer;
  v_new_total integer;
  v_payment   public.payments%rowtype;
  v_refunded  integer;
  v_diff      integer;
  v_refund    uuid;
  v_account   uuid;
  v_txn       uuid;
  v_coin_back integer;
  v_kept      integer;
begin
  select * into v_sub from public.order_substitutions where id = p_substitution_id for update;
  if not found or v_sub.status <> 'pending' then
    raise exception 'SUBSTITUTION_NOT_PENDING' using errcode = 'P0001';
  end if;
  select * into v_order from public.orders where id = v_sub.order_id for update;
  if v_order.status not in ('placed', 'accepted', 'preparing') then
    raise exception 'ORDER_LOCKED' using errcode = 'P0001';
  end if;
  select * into v_item from public.order_items where id = v_sub.order_item_id for update;

  select p.id, p.track_inventory, p.tax_percent, v.quantity_on_hand, v.reserved_quantity
    into v_product
    from public.product_variants v join public.products p on p.id = v.product_id
   where v.id = v_sub.proposed_variant_id and p.store_id = v_order.store_id
     and p.is_available and p.archived_at is null and v.is_available
     for update of v;
  if not found or (v_product.track_inventory and v_product.quantity_on_hand - v_product.reserved_quantity < v_sub.proposed_quantity) then
    raise exception 'SUBSTITUTE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select coalesce(sum(reserved_change), 0) into v_held from public.inventory_ledger
   where reference_type = 'order' and reference_id = v_order.id and variant_id = v_item.variant_id;
  v_held := least(v_held, v_item.quantity);
  if v_held > 0 then
    update public.product_variants set reserved_quantity = reserved_quantity - v_held
     where id = v_item.variant_id returning quantity_on_hand, reserved_quantity into v_on_hand, v_reserved;
    insert into public.inventory_ledger (store_id, product_id, variant_id, movement_type, on_hand_change, reserved_change,
      on_hand_after, reserved_after, reference_type, reference_id, performed_by_type, notes)
    values (v_order.store_id, v_item.product_id, v_item.variant_id, 'order_released', 0, -v_held, v_on_hand, v_reserved,
      'order', v_order.id, 'system', 'Substituted');
  end if;

  if v_product.track_inventory then
    update public.product_variants set reserved_quantity = reserved_quantity + v_sub.proposed_quantity
     where id = v_sub.proposed_variant_id returning quantity_on_hand, reserved_quantity into v_on_hand, v_reserved;
    insert into public.inventory_ledger (store_id, product_id, variant_id, movement_type, on_hand_change, reserved_change,
      on_hand_after, reserved_after, reference_type, reference_id, performed_by_type, notes)
    values (v_order.store_id, v_sub.proposed_product_id, v_sub.proposed_variant_id, 'order_reserved', 0, v_sub.proposed_quantity,
      v_on_hand, v_reserved, 'order', v_order.id, 'system', 'Substitute');
  end if;

  v_line_sub := v_sub.proposed_unit_price_paise * v_sub.proposed_quantity;

  -- The substitute keeps the replaced line's coin share, up to its own price;
  -- only the rest comes back. A substitution never raises the total.
  v_kept := least(coalesce(v_item.coin_discount_paise, 0), v_line_sub);
  v_coin_back := public.return_coin_share(v_order.id, v_item.id, v_kept);
  select coin_discount_paise into v_kept from public.order_items where id = v_item.id;
  v_line_tax := floor(((v_line_sub - v_kept) * round(v_product.tax_percent * 100) + 5000) / 10000);

  update public.order_items set is_active = false, replaced_by_substitution_id = v_sub.id, coin_discount_paise = 0
   where id = v_item.id;
  insert into public.order_items (
    order_id, product_id, variant_id, product_name, variant_name, unit_price_paise, quantity,
    tax_percent, tax_paise, line_total_paise, discount_paise, coin_discount_paise
  ) values (
    v_order.id, v_sub.proposed_product_id, v_sub.proposed_variant_id, v_sub.proposed_name, v_sub.proposed_variant_name,
    v_sub.proposed_unit_price_paise, v_sub.proposed_quantity, v_product.tax_percent, v_line_tax, v_line_sub + v_line_tax,
    v_kept, v_kept
  )
  returning id into v_new_item;

  select coalesce(sum(unit_price_paise * quantity), 0), coalesce(sum(tax_paise), 0) into v_subtotal, v_tax
    from public.order_items where order_id = v_order.id and is_active;
  v_discount := least(greatest(v_order.discount_paise - v_coin_back, 0), v_subtotal);
  v_new_total := v_subtotal - v_discount + v_order.delivery_fee_paise + v_tax;

  update public.orders
     set subtotal_paise = v_subtotal, discount_paise = v_discount, tax_paise = v_tax, total_paise = v_new_total
   where id = v_order.id;

  update public.order_substitutions
     set status = 'approved', responded_at = now(), new_order_item_id = v_new_item,
         auto_approved = (p_actor = 'system')
   where id = v_sub.id;

  select * into v_payment from public.payments where order_id = v_order.id and status = 'paid'
   order by created_at desc limit 1;
  if found then
    select coalesce(sum(amount_paise), 0) into v_refunded from public.refunds
     where payment_id = v_payment.id and status <> 'failed';
    v_diff := v_payment.amount_paise - v_refunded - v_new_total;
    if v_diff > 0 then
      insert into public.refunds (order_id, payment_id, store_id, customer_id, amount_paise, currency, method, provider,
        reason, initiated_by, kind, substitution_id)
      values (v_order.id, v_payment.id, v_order.store_id, v_order.customer_id, v_diff, v_payment.currency,
        case v_payment.provider when 'khata' then 'khata_credit' when 'cash' then 'cash' else 'provider' end,
        case when v_payment.provider in ('khata', 'cash') then null else v_payment.provider end,
        'Substitution cost less', 'system', 'adjustment', v_sub.id)
      returning id into v_refund;
      insert into public.refund_events (refund_id, from_status, to_status, source, note)
      values (v_refund, null, 'initiated', 'system', 'Difference after a substitution');
      if v_payment.provider = 'khata' then
        select id into v_account from public.khata_accounts where customer_id = v_order.customer_id and store_id = v_order.store_id for update;
        insert into public.khata_transactions (account_id, type, amount_paise, description, order_id, entry_kind, recorded_by_type, refund_id)
        values (v_account, 'credit', v_diff, 'Substitution difference, order ' || v_order.order_number, v_order.id, 'refund_credit', 'system', v_refund)
        returning id into v_txn;
        update public.refunds set khata_transaction_id = v_txn where id = v_refund;
        perform public.record_refund_update(jsonb_build_object('refund_id', v_refund, 'to_status', 'refunded', 'source', 'system', 'note', 'Credited to khata'));
      end if;
    end if;
  end if;

  return jsonb_build_object('order_id', v_order.id, 'new_item_id', v_new_item, 'total_paise', v_new_total, 'refund_id', v_refund,
    'coin_discount_returned_paise', v_coin_back);
end;
$$;

revoke all on function public.apply_substitution(uuid, text) from public, anon, authenticated;
grant execute on function public.apply_substitution(uuid, text) to service_role;

reset lock_timeout;
