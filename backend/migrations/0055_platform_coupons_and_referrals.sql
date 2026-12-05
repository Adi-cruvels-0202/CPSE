-- 0055_platform_coupons_and_referrals.sql
-- Platform rewards, Phase 2c.
--
-- 1. Platform coupons (decision D2: one coupon engine, extended). A coupon
--    with no store is CPSE-wide: usable at any shop (or only at some shop
--    types), funded by CPSE, and optionally not combinable with coins.
--    create_order (restated below, unchanged apart from the coupon lookup)
--    re-checks it under the same row lock as a shop coupon, so two orders
--    can never both take its last use.
-- 2. Referrals. Every customer has a code. A new customer who enters one
--    before their first order is linked to the referrer once; when that
--    first order completes (and meets the minimum), both get bonus coins
--    through the coin ledger — once, with the usual pending window.

-- ── Platform coupons ────────────────────────────────────────────────────────

alter table public.coupons alter column store_id drop not null;
alter table public.coupons add column if not exists shop_categories text[];
alter table public.coupons add column if not exists stackable_with_coins boolean not null default true;
alter table public.coupons add column if not exists created_by uuid;

alter table public.coupons drop constraint if exists coupons_source;
alter table public.coupons add constraint coupons_source check (source in ('merchant', 'reward', 'platform'));
-- A coupon with no store is a platform coupon, and only a platform coupon has no store.
alter table public.coupons drop constraint if exists coupons_platform_scope;
alter table public.coupons add constraint coupons_platform_scope check ((store_id is null) = (source = 'platform'));
alter table public.coupons drop constraint if exists coupons_shop_categories_scope;
alter table public.coupons add constraint coupons_shop_categories_scope check (shop_categories is null or store_id is null);

create unique index if not exists coupons_platform_code_key on public.coupons (code) where store_id is null;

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
  'platform_coupon_created', 'platform_coupon_changed', 'referral_rejected'
));
alter table public.admin_actions drop constraint if exists admin_actions_target_type;
alter table public.admin_actions add constraint admin_actions_target_type
  check (target_type in ('store', 'account', 'admin', 'settings', 'voucher_brand', 'voucher_order', 'delivery', 'delivery_provider', 'delivery_zone', 'rider', 'coupon', 'referral'));

-- ── create_order: the coupon may be a platform coupon ───────────────────────
create or replace function public.create_order(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_customer_id     uuid := (payload ->> 'customer_id')::uuid;
  v_store_id        uuid := (payload ->> 'store_id')::uuid;
  v_cart_id         uuid := nullif(payload ->> 'cart_id', '')::uuid;
  v_idempotency_key text := nullif(payload ->> 'idempotency_key', '');
  v_status          order_status := (payload ->> 'status')::order_status;
  v_method          text := coalesce(nullif(payload ->> 'payment_method', ''),
                                     case when payload -> 'payment' is not null
                                           and payload -> 'payment' <> 'null'::jsonb then 'online' else 'cash' end);
  v_total           integer := (payload ->> 'total_paise')::integer;
  v_coupon_in       jsonb := nullif(payload -> 'coupon', 'null'::jsonb);
  v_loyalty_in      jsonb := nullif(payload -> 'loyalty', 'null'::jsonb);
  v_order_id        uuid;
  v_order_number    text;
  v_item            jsonb;
  v_product_id      uuid;
  v_variant_id      uuid;
  v_quantity        integer;
  v_tracked         boolean;
  v_on_hand         integer;
  v_reserved        integer;
  v_offer           public.store_offers%rowtype;
  v_reason          text;
  v_coupon          public.coupons%rowtype;
  v_used_total      integer;
  v_used_by_me      integer;
  v_account         record;
  v_due_days        integer;
  v_timezone        text;
begin
  if v_idempotency_key is not null then
    select id, order_number into v_order_id, v_order_number
      from public.orders
     where customer_id = v_customer_id
       and idempotency_key = v_idempotency_key;
    if found then
      return jsonb_build_object('order_id', v_order_id, 'order_number', v_order_number, 'replayed', true);
    end if;
  end if;

  insert into public.orders (
    store_id, customer_id, fulfilment_mode, status, payment_status, payment_method,
    address_id, delivery_address, store_snapshot,
    subtotal_paise, discount_paise, delivery_fee_paise, tax_paise, total_paise,
    customer_note, idempotency_key, coupon_code, loyalty_points_redeemed, substitution_preference
  ) values (
    v_store_id, v_customer_id,
    (payload ->> 'fulfilment_mode')::fulfilment_mode,
    v_status,
    (payload ->> 'payment_status')::payment_status,
    v_method,
    nullif(payload ->> 'address_id', '')::uuid,
    payload -> 'delivery_address',
    payload -> 'store_snapshot',
    (payload ->> 'subtotal_paise')::integer,
    (payload ->> 'discount_paise')::integer,
    (payload ->> 'delivery_fee_paise')::integer,
    (payload ->> 'tax_paise')::integer,
    v_total,
    nullif(payload ->> 'customer_note', ''),
    v_idempotency_key,
    v_coupon_in ->> 'code',
    coalesce((v_loyalty_in ->> 'points')::integer, 0),
    coalesce(nullif(payload ->> 'substitution_preference', ''), 'contact_me')
  )
  returning id, order_number into v_order_id, v_order_number;

  for v_item in
    select value from jsonb_array_elements(payload -> 'items') order by value ->> 'variant_id'
  loop
    v_product_id := (v_item ->> 'product_id')::uuid;
    v_variant_id := nullif(v_item ->> 'variant_id', '')::uuid;
    v_quantity   := (v_item ->> 'quantity')::integer;

    select p.track_inventory, v.quantity_on_hand, v.reserved_quantity
      into v_tracked, v_on_hand, v_reserved
      from public.product_variants v
      join public.products p on p.id = v.product_id
     where v.id = v_variant_id
       and p.id = v_product_id
       and p.store_id = v_store_id
       and p.is_available
       and p.archived_at is null
       and v.is_available
       for update of v;

    if not found or (v_tracked and v_on_hand - v_reserved < v_quantity) then
      raise exception 'ITEM_UNAVAILABLE:%', coalesce(v_item ->> 'product_name', 'An item') using errcode = 'P0001';
    end if;

    -- An offer price is honoured only if the offer can still sell this many.
    if nullif(v_item ->> 'offer_id', '') is not null then
      select * into v_offer from public.store_offers
       where id = (v_item ->> 'offer_id')::uuid and variant_id = v_variant_id and store_id = v_store_id
         for update;
      if not found then
        raise exception 'OFFER_ENDED:%', coalesce(v_item ->> 'product_name', 'An item') using errcode = 'P0001';
      end if;
      v_reason := public.offer_end_reason(v_offer, v_quantity);
      if v_reason is not null or v_offer.offer_price_paise <> (v_item ->> 'unit_price_paise')::integer then
        raise exception 'OFFER_ENDED:%', coalesce(v_item ->> 'product_name', 'An item') using errcode = 'P0001';
      end if;
      update public.store_offers
         set quantity_sold = quantity_sold + v_quantity,
             ended_at = case when quantity_limit is not null and quantity_sold + v_quantity >= quantity_limit then now() end,
             end_reason = case when quantity_limit is not null and quantity_sold + v_quantity >= quantity_limit then 'sold_out' end
       where id = v_offer.id;
    end if;

    insert into public.order_items (
      order_id, product_id, variant_id, product_name, variant_name, sku,
      image_url, unit_price_paise, quantity, tax_percent, tax_paise, line_total_paise,
      offer_id, list_unit_price_paise, discount_paise
    ) values (
      v_order_id, v_product_id, v_variant_id,
      v_item ->> 'product_name',
      nullif(v_item ->> 'variant_name', ''),
      nullif(v_item ->> 'sku', ''),
      nullif(v_item ->> 'image_url', ''),
      (v_item ->> 'unit_price_paise')::integer,
      v_quantity,
      coalesce((v_item ->> 'tax_percent')::numeric, 0),
      coalesce((v_item ->> 'tax_paise')::integer, 0),
      (v_item ->> 'line_total_paise')::integer,
      nullif(v_item ->> 'offer_id', '')::uuid,
      nullif(v_item ->> 'list_unit_price_paise', '')::integer,
      coalesce((v_item ->> 'discount_paise')::integer, 0)
    );

    if v_tracked then
      update public.product_variants
         set reserved_quantity = reserved_quantity + v_quantity
       where id = v_variant_id
       returning quantity_on_hand, reserved_quantity into v_on_hand, v_reserved;

      insert into public.inventory_ledger (
        store_id, product_id, variant_id, movement_type,
        on_hand_change, reserved_change, on_hand_after, reserved_after,
        reference_type, reference_id, performed_by_type, performed_by_id
      ) values (
        v_store_id, v_product_id, v_variant_id, 'order_reserved',
        0, v_quantity, v_on_hand, v_reserved,
        'order', v_order_id, 'customer', v_customer_id
      );
    end if;
  end loop;

  -- The coupon: still active, in its window, under both usage limits.
  if v_coupon_in is not null then
    -- This shop's coupon, or a CPSE-wide one (migration 0055).
    select * into v_coupon from public.coupons
     where id = (v_coupon_in ->> 'coupon_id')::uuid and (store_id = v_store_id or store_id is null)
       for update;
    if not found or not v_coupon.is_active then
      raise exception 'COUPON_INVALID:inactive' using errcode = 'P0001';
    end if;
    if v_coupon.store_id is null and v_coupon.shop_categories is not null
       and not exists (select 1 from public.stores where id = v_store_id and shop_category::text = any (v_coupon.shop_categories)) then
      raise exception 'COUPON_INVALID:not_here' using errcode = 'P0001';
    end if;
    if now() < v_coupon.starts_at or (v_coupon.ends_at is not null and now() >= v_coupon.ends_at) then
      raise exception 'COUPON_INVALID:expired' using errcode = 'P0001';
    end if;
    if v_coupon.customer_id is not null and v_coupon.customer_id <> v_customer_id then
      raise exception 'COUPON_INVALID:not_yours' using errcode = 'P0001';
    end if;
    select count(*) filter (where true), count(*) filter (where customer_id = v_customer_id)
      into v_used_total, v_used_by_me
      from public.coupon_redemptions where coupon_id = v_coupon.id and status = 'applied';
    if v_coupon.max_uses is not null and v_used_total >= v_coupon.max_uses then
      raise exception 'COUPON_INVALID:used_up' using errcode = 'P0001';
    end if;
    if v_used_by_me >= v_coupon.max_uses_per_customer then
      raise exception 'COUPON_INVALID:already_used' using errcode = 'P0001';
    end if;
    insert into public.coupon_redemptions (coupon_id, order_id, customer_id, store_id, discount_paise, waived_delivery_paise)
    values (v_coupon.id, v_order_id, v_customer_id, v_store_id,
            coalesce((v_coupon_in ->> 'discount_paise')::integer, 0),
            coalesce((v_coupon_in ->> 'waived_delivery_paise')::integer, 0));
  end if;

  -- Points: taken from the balance under its lock.
  if v_loyalty_in is not null and coalesce((v_loyalty_in ->> 'points')::integer, 0) > 0 then
    perform public.post_loyalty_points(
      v_store_id, v_customer_id, 'redeem', -((v_loyalty_in ->> 'points')::integer), v_order_id, null,
      'Redeemed on order ' || v_order_number, 'customer', v_customer_id
    );
  end if;

  insert into public.order_status_history (order_id, from_status, to_status, changed_by, note)
  values (v_order_id, null, v_status, 'customer', payload ->> 'history_note');

  if payload -> 'payment' is not null and payload -> 'payment' <> 'null'::jsonb then
    insert into public.payments (order_id, provider, amount_paise, currency, status)
    values (
      v_order_id,
      payload -> 'payment' ->> 'provider',
      (payload -> 'payment' ->> 'amount_paise')::integer,
      coalesce(payload -> 'payment' ->> 'currency', 'INR'),
      coalesce((payload -> 'payment' ->> 'status')::payment_status, 'pending')
    );
  end if;

  if v_method = 'khata' then
    select s.khata_due_days, s.timezone into v_due_days, v_timezone
      from public.stores s where s.id = v_store_id and s.khata_enabled;
    if not found then
      raise exception 'KHATA_UNAVAILABLE' using errcode = 'P0001';
    end if;

    select * into v_account from public.khata_accounts
     where customer_id = v_customer_id and store_id = v_store_id and is_active
       for update;
    if not found or v_account.credit_limit_paise is null then
      raise exception 'KHATA_UNAVAILABLE' using errcode = 'P0001';
    end if;
    if v_account.balance_paise + v_total > v_account.credit_limit_paise then
      raise exception 'KHATA_LIMIT_EXCEEDED:%', greatest(v_account.credit_limit_paise - v_account.balance_paise, 0)
        using errcode = 'P0001';
    end if;

    if v_total > 0 then
      insert into public.khata_transactions (
        account_id, type, amount_paise, description, order_id, entry_kind, due_date,
        recorded_by_type, recorded_by_id
      ) values (
        v_account.id, 'debit', v_total, 'Order ' || v_order_number, v_order_id, 'charge',
        (now() at time zone v_timezone)::date + v_due_days,
        'customer', v_customer_id
      );

      insert into public.payments (order_id, provider, amount_paise, currency, status, paid_at, raw_payload)
      values (v_order_id, 'khata', v_total, 'INR', 'paid', now(), jsonb_build_object('account_id', v_account.id));

      update public.orders set payment_status = 'paid' where id = v_order_id;
    end if;
  end if;

  if v_cart_id is not null then
    update public.carts set checked_out_at = now() where id = v_cart_id and customer_id = v_customer_id;
    delete from public.cart_items where cart_id = v_cart_id;
  end if;

  return jsonb_build_object('order_id', v_order_id, 'order_number', v_order_number, 'replayed', false);
end;
$$;

revoke all on function public.create_order(jsonb) from public, anon, authenticated;
grant execute on function public.create_order(jsonb) to service_role;

-- ── Referrals ───────────────────────────────────────────────────────────────

alter table public.reward_settings add column if not exists referral_enabled boolean not null default false;
alter table public.reward_settings add column if not exists referrer_bonus integer not null default 50;
alter table public.reward_settings add column if not exists referee_bonus integer not null default 25;
alter table public.reward_settings add column if not exists referral_min_order_paise integer not null default 0;
alter table public.reward_settings add column if not exists max_referrals_per_customer integer default 50;

alter table public.reward_settings drop constraint if exists reward_settings_referral_limits;
alter table public.reward_settings add constraint reward_settings_referral_limits check (
  referrer_bonus between 0 and 100000 and referee_bonus between 0 and 100000 and referral_min_order_paise >= 0
  and (max_referrals_per_customer is null or max_referrals_per_customer between 1 and 10000)
);

create table if not exists public.referral_codes (
  customer_id  uuid primary key references public.customers (id) on delete cascade,
  code         text not null,
  created_at   timestamptz not null default now(),
  constraint referral_codes_format check (code ~ '^[A-Z0-9]{6,12}$')
);
create unique index if not exists referral_codes_code_key on public.referral_codes (code);
alter table public.referral_codes enable row level security;

create table if not exists public.referrals (
  id                   uuid primary key default gen_random_uuid(),
  referrer_id          uuid not null references public.customers (id) on delete cascade,
  referee_id           uuid not null references public.customers (id) on delete cascade,
  code                 text not null,
  -- pending: waiting for the new customer's first completed order;
  -- rewarded: both got their coins; rejected: an admin stopped it (fraud).
  status               text not null default 'pending',
  qualifying_order_id  uuid references public.orders (id) on delete set null,
  referrer_coins       integer not null default 0,
  referee_coins        integer not null default 0,
  rejected_reason      text,
  rewarded_at          timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint referrals_status check (status in ('pending', 'rewarded', 'rejected')),
  constraint referrals_not_self check (referrer_id <> referee_id),
  constraint referrals_coins check (referrer_coins >= 0 and referee_coins >= 0)
);
-- Each customer can be referred once.
create unique index if not exists referrals_referee_key on public.referrals (referee_id);
create index if not exists referrals_referrer_idx on public.referrals (referrer_id, created_at desc);
create index if not exists referrals_order_idx on public.referrals (qualifying_order_id);

drop trigger if exists referrals_set_updated_at on public.referrals;
create trigger referrals_set_updated_at before update on public.referrals
  for each row execute function public.set_updated_at();
alter table public.referrals enable row level security;

-- When a referred customer's first order completes, both are rewarded once.
create or replace function public.reward_referral()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rules     public.reward_settings%rowtype;
  v_ref       public.referrals%rowtype;
  v_avail_at  timestamptz;
  v_expires   timestamptz;
  v_completed integer;
begin
  select * into v_rules from public.reward_settings where id;
  if not found or not v_rules.referral_enabled then return null; end if;

  select * into v_ref from public.referrals where referee_id = new.customer_id and status = 'pending' for update;
  if not found then return null; end if;

  select count(*) into v_completed from public.orders where customer_id = new.customer_id and status = 'completed';
  if v_completed <> 1 then return null; end if;
  if greatest(new.subtotal_paise - new.discount_paise, 0) < v_rules.referral_min_order_paise then return null; end if;

  v_avail_at := now() + make_interval(days => v_rules.pending_days);
  v_expires := case when v_rules.expiry_days is null then null else v_avail_at + make_interval(days => v_rules.expiry_days) end;

  if v_rules.referee_bonus > 0 then
    perform public.post_reward_entry(new.customer_id, 'bonus', v_rules.referee_bonus, 'Welcome bonus for joining with a referral',
      'referral:' || v_ref.id || ':referee', new.id, new.store_id, null, null, v_avail_at, v_expires);
  end if;
  if v_rules.referrer_bonus > 0 then
    perform public.post_reward_entry(v_ref.referrer_id, 'bonus', v_rules.referrer_bonus, 'Referral bonus: a friend completed their first order',
      'referral:' || v_ref.id || ':referrer', null, null, null, null, v_avail_at, v_expires);
    insert into public.notifications (customer_id, type, title, body, payload)
    values (v_ref.referrer_id, 'loyalty_updated', 'You earned ' || v_rules.referrer_bonus || ' CPSE coins',
      'A friend you invited completed their first order.',
      jsonb_build_object('kind', 'referral', 'referral_id', v_ref.id, 'coins', v_rules.referrer_bonus));
  end if;

  update public.referrals
     set status = 'rewarded', qualifying_order_id = new.id, rewarded_at = now(),
         referrer_coins = v_rules.referrer_bonus, referee_coins = v_rules.referee_bonus
   where id = v_ref.id;
  return null;
end;
$$;

drop trigger if exists orders_reward_referral on public.orders;
create trigger orders_reward_referral
  after update of status on public.orders
  for each row
  when (new.status = 'completed' and old.status is distinct from 'completed')
  execute function public.reward_referral();
