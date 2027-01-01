-- 0067 — reward analytics: what coins, campaigns and coupons did in a period.
--
-- Read-only. One function sums the append-only records (reward_ledger,
-- reward_campaign_grants, coupon_redemptions) over [p_from, p_to) so the
-- admin screen never pulls every row into Node. Nothing is written.
--
--   totals         coins by kind: earned on orders, bonuses (first order,
--                  milestone, referral), campaign coins, used at shops, used
--                  for vouchers, given back, taken back by refunds, expired,
--                  admin adjustments
--   by_city        per shop city (lower(btrim(stores.city)), as campaigns use it)
--   by_shop_type   per stores.shop_category
--   by_day         per India date
--   coin_campaigns / coupon_campaigns
--                  every campaign whose window overlaps the period: what it
--                  gave in the period, and its whole budget used and left
--   coupons        the 20 coupons that gave the most discount in the period
--
-- Money is what was really given: coin discounts from reward_funding_records
-- (orders not called off), vouchers at face value (not failed), coupons as used.
--
-- A ledger row counts on the day it was written (coins are positive; the kind
-- says which way they moved). Campaign coins are ledger 'bonus' rows too: the
-- grants table says which, so "bonus" here excludes them.
--
-- Re-runnable.

-- Range scans by time on the records the function reads. Building them blocks
-- writes to these tables briefly: give up rather than queue checkouts behind it.
set lock_timeout = '5s';
create index if not exists reward_ledger_created_idx on public.reward_ledger (created_at);
create index if not exists reward_campaign_grants_created_idx on public.reward_campaign_grants (created_at);
create index if not exists coupon_redemptions_created_idx on public.coupon_redemptions (created_at);
create index if not exists reward_funding_records_created_idx on public.reward_funding_records (created_at);
create index if not exists voucher_orders_created_idx on public.voucher_orders (created_at);

create or replace function public.reward_analytics(p_from timestamptz, p_to timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with
  l as (
    select r.kind, r.coins, r.order_id, r.store_id, r.reference_entry_id,
           (r.created_at at time zone 'Asia/Kolkata')::date as day,
           coalesce(nullif(lower(btrim(s.city)), ''), '') as city,
           coalesce(s.shop_category::text, '') as shop_type,
           exists (select 1 from public.reward_campaign_grants g where g.ledger_entry_id = r.id) as is_campaign
      from public.reward_ledger r
      left join public.stores s on s.id = r.store_id
     where r.created_at >= p_from and r.created_at < p_to
       and r.kind in ('earn', 'bonus', 'redeem', 'redeem_return', 'reversal', 'expire', 'adjust_credit', 'adjust_debit')
  ),
  cr as (
    select cr.coupon_id, cr.order_id, cr.discount_paise, cr.waived_delivery_paise, cr.status, cr.coupon_campaign_id,
           coalesce(nullif(lower(btrim(s.city)), ''), '') as city,
           coalesce(s.shop_category::text, '') as shop_type
      from public.coupon_redemptions cr
      left join public.stores s on s.id = cr.store_id
     where cr.created_at >= p_from and cr.created_at < p_to
  ),
  -- What coin discounts were really worth, and who pays (0052; reduced in place by 0062
  -- when a line could not be packed). Orders called off since are left out.
  f as (
    select fr.order_id, fr.discount_paise, fr.platform_paise, fr.merchant_paise,
           coalesce(nullif(lower(btrim(s.city)), ''), '') as city,
           coalesce(s.shop_category::text, '') as shop_type
      from public.reward_funding_records fr
      left join public.stores s on s.id = fr.store_id
     where fr.created_at >= p_from and fr.created_at < p_to and fr.status <> 'reversed'
  ),
  fund_dims as (
    select 'city' as dim, city as key, order_id, discount_paise from f
    union all
    select 'shop_type', shop_type, order_id, discount_paise from f
  ),
  dim_fund as (
    select dim, key, count(distinct order_id) as orders_with_coins, coalesce(sum(discount_paise), 0) as coin_discount_paise
      from fund_dims group by dim, key
  ),
  -- Per city / shop type: one row per dimension value.
  dims as (
    select 'city' as dim, city as key, kind, coins, order_id, is_campaign, store_id from l
    union all
    select 'shop_type', shop_type, kind, coins, order_id, is_campaign, store_id from l
  ),
  coupon_dims as (
    select 'city' as dim, city as key, discount_paise, waived_delivery_paise, order_id from cr where status = 'applied'
    union all
    select 'shop_type', shop_type, discount_paise, waived_delivery_paise, order_id from cr where status = 'applied'
  ),
  dim_coins as (
    select dim, key,
           coalesce(sum(coins) filter (where kind = 'earn'), 0) as earned,
           coalesce(sum(coins) filter (where kind = 'bonus' and is_campaign), 0) as campaign,
           coalesce(sum(coins) filter (where kind = 'bonus' and not is_campaign), 0) as bonus,
           coalesce(sum(coins) filter (where kind = 'redeem' and store_id is not null), 0)
             - coalesce(sum(coins) filter (where kind = 'redeem_return' and store_id is not null), 0) as used,
           coalesce(sum(coins) filter (where kind = 'reversal'), 0) as reversed,
           count(distinct order_id) filter (where kind = 'earn') as orders_earning
      from dims
     where store_id is not null
     group by dim, key
  ),
  dim_coupons as (
    select dim, key, count(*) as coupon_uses,
           coalesce(sum(discount_paise), 0) as coupon_discount_paise,
           coalesce(sum(waived_delivery_paise), 0) as coupon_waived_delivery_paise
      from coupon_dims
     group by dim, key
  ),
  dim_rows as (
    select coalesce(c.dim, k.dim, fd.dim) as dim, coalesce(c.key, k.key, fd.key) as key,
           jsonb_build_object(
             'key', coalesce(c.key, k.key, fd.key),
             'earned', coalesce(c.earned, 0), 'bonus', coalesce(c.bonus, 0), 'campaign', coalesce(c.campaign, 0),
             'used', coalesce(c.used, 0), 'reversed', coalesce(c.reversed, 0),
             'ordersEarning', coalesce(c.orders_earning, 0), 'ordersWithCoins', coalesce(fd.orders_with_coins, 0),
             'coinDiscountPaise', coalesce(fd.coin_discount_paise, 0),
             'couponUses', coalesce(k.coupon_uses, 0), 'couponDiscountPaise', coalesce(k.coupon_discount_paise, 0),
             'couponWaivedDeliveryPaise', coalesce(k.coupon_waived_delivery_paise, 0)
           ) as row,
           coalesce(c.earned, 0) + coalesce(c.bonus, 0) + coalesce(c.campaign, 0) + coalesce(c.used, 0) as weight
      from dim_coins c
      full join dim_coupons k on k.dim = c.dim and k.key = c.key
      full join dim_fund fd on fd.dim = coalesce(c.dim, k.dim) and fd.key = coalesce(c.key, k.key)
  ),
  days as (
    select day,
           coalesce(sum(coins) filter (where kind in ('earn', 'bonus')), 0) as given,
           coalesce(sum(coins) filter (where kind = 'redeem'), 0) - coalesce(sum(coins) filter (where kind = 'redeem_return'), 0) as used,
           coalesce(sum(coins) filter (where kind = 'expire'), 0) as expired
      from l group by day
  ),
  coin_campaigns as (
    select c.id, c.name, c.kind, c.multiplier, c.bonus_coins, c.store_id, st.name as store_name, c.budget_coins,
           c.starts_at, c.ends_at, c.is_active, c.approved_at,
           coalesce((select sum(g.coins) from public.reward_campaign_grants g
                      where g.campaign_id = c.id and g.created_at >= p_from and g.created_at < p_to), 0) as given,
           coalesce((select sum(g.value_paise) from public.reward_campaign_grants g
                      where g.campaign_id = c.id and g.created_at >= p_from and g.created_at < p_to), 0) as given_value_paise,
           coalesce((select sum(r.coins) from public.reward_ledger r
                       join public.reward_campaign_grants g on g.ledger_entry_id = r.reference_entry_id
                      where g.campaign_id = c.id and r.kind = 'reversal' and r.created_at >= p_from and r.created_at < p_to), 0) as taken_back,
           (select count(distinct g.customer_id) from public.reward_campaign_grants g
             where g.campaign_id = c.id and g.created_at >= p_from and g.created_at < p_to) as customers,
           (select count(distinct g.order_id) from public.reward_campaign_grants g
             where g.campaign_id = c.id and g.created_at >= p_from and g.created_at < p_to) as orders,
           public.reward_campaign_spent(c.id) as spent_total
      from public.reward_campaigns c
      left join public.stores st on st.id = c.store_id
     -- Overlapping the period, or granting in it (an order placed before the end can complete after it).
     where (c.starts_at < p_to and c.ends_at > p_from)
        or exists (select 1 from public.reward_campaign_grants g
                    where g.campaign_id = c.id and g.created_at >= p_from and g.created_at < p_to)
  ),
  coupon_campaigns as (
    select c.id, c.name, c.store_id, st.name as store_name, c.budget_paise, c.starts_at, c.ends_at, c.is_active,
           (select count(*) from cr where cr.coupon_campaign_id = c.id and cr.status = 'applied') as uses,
           coalesce((select sum(cr.discount_paise + cr.waived_delivery_paise) from cr
                      where cr.coupon_campaign_id = c.id and cr.status = 'applied'), 0) as given_paise,
           -- The counter checkout enforces the budget against (0061).
           c.spent_paise as spent_total
      from public.coupon_campaigns c
      left join public.stores st on st.id = c.store_id
     where c.starts_at < p_to and c.ends_at > p_from
  ),
  coupon_use as (
    select cp.id, cp.code, cp.title, cp.source, st.name as store_name,
           count(*) filter (where cr.status = 'applied') as uses,
           count(*) filter (where cr.status = 'reversed') as reversed_uses,
           coalesce(sum(cr.discount_paise) filter (where cr.status = 'applied'), 0) as discount_paise,
           coalesce(sum(cr.waived_delivery_paise) filter (where cr.status = 'applied'), 0) as waived_delivery_paise
      from cr
      join public.coupons cp on cp.id = cr.coupon_id
      left join public.stores st on st.id = cp.store_id
     group by cp.id, cp.code, cp.title, cp.source, st.name
  )
  select jsonb_build_object(
    'totals', (
      select jsonb_build_object(
        'earned', coalesce(sum(coins) filter (where kind = 'earn'), 0),
        'bonus', coalesce(sum(coins) filter (where kind = 'bonus' and not is_campaign), 0),
        'campaign', coalesce(sum(coins) filter (where kind = 'bonus' and is_campaign), 0),
        'usedAtShops', coalesce(sum(coins) filter (where kind = 'redeem' and store_id is not null), 0),
        'returnedAtShops', coalesce(sum(coins) filter (where kind = 'redeem_return' and store_id is not null), 0),
        'usedForVouchers', coalesce(sum(coins) filter (where kind = 'redeem' and store_id is null), 0),
        'returnedForVouchers', coalesce(sum(coins) filter (where kind = 'redeem_return' and store_id is null), 0),
        'reversed', coalesce(sum(coins) filter (where kind = 'reversal'), 0),
        'expired', coalesce(sum(coins) filter (where kind = 'expire'), 0),
        'adjustedIn', coalesce(sum(coins) filter (where kind = 'adjust_credit'), 0),
        'adjustedOut', coalesce(sum(coins) filter (where kind = 'adjust_debit'), 0),
        'ordersEarning', count(distinct order_id) filter (where kind = 'earn'),
        'ordersWithCoins', (select count(distinct order_id) from f),
        'coinDiscountPaise', (select coalesce(sum(discount_paise), 0) from f),
        'coinDiscountPlatformPaise', (select coalesce(sum(platform_paise), 0) from f),
        'coinDiscountMerchantPaise', (select coalesce(sum(merchant_paise), 0) from f),
        'voucherValuePaise', (select coalesce(sum(v.denomination_paise), 0) from public.voucher_orders v
                               where v.created_at >= p_from and v.created_at < p_to and v.status <> 'failed'),
        'couponUses', (select count(*) from cr where status = 'applied'),
        'couponUsesReversed', (select count(*) from cr where status = 'reversed'),
        'couponDiscountPaise', (select coalesce(sum(discount_paise), 0) from cr where status = 'applied'),
        'couponWaivedDeliveryPaise', (select coalesce(sum(waived_delivery_paise), 0) from cr where status = 'applied')
      ) from l
    ),
    'byCity', coalesce((select jsonb_agg(row order by weight desc, key) from dim_rows where dim = 'city'), '[]'::jsonb),
    'byShopType', coalesce((select jsonb_agg(row order by weight desc, key) from dim_rows where dim = 'shop_type'), '[]'::jsonb),
    'byDay', coalesce((select jsonb_agg(jsonb_build_object('day', day, 'given', given, 'used', used, 'expired', expired) order by day) from days), '[]'::jsonb),
    'coinCampaigns', coalesce((select jsonb_agg(jsonb_build_object(
        'id', id, 'name', name, 'kind', kind, 'multiplier', multiplier, 'bonusCoins', bonus_coins,
        'fundedBy', case when store_id is null then 'cpse' else 'shop' end, 'storeName', store_name,
        'startsAt', starts_at, 'endsAt', ends_at, 'isActive', is_active, 'approved', store_id is null or approved_at is not null,
        'givenCoins', given, 'givenValuePaise', given_value_paise, 'takenBackCoins', taken_back,
        'customers', customers, 'orders', orders,
        'budgetCoins', budget_coins, 'spentCoins', spent_total, 'leftCoins', greatest(budget_coins - spent_total, 0)
      ) order by given desc, starts_at desc) from coin_campaigns), '[]'::jsonb),
    'couponCampaigns', coalesce((select jsonb_agg(jsonb_build_object(
        'id', id, 'name', name, 'fundedBy', case when store_id is null then 'cpse' else 'shop' end, 'storeName', store_name,
        'startsAt', starts_at, 'endsAt', ends_at, 'isActive', is_active,
        'uses', uses, 'givenPaise', given_paise,
        'budgetPaise', budget_paise, 'spentPaise', spent_total, 'leftPaise', greatest(budget_paise - spent_total, 0)
      ) order by given_paise desc, starts_at desc) from coupon_campaigns), '[]'::jsonb),
    'coupons', coalesce((select jsonb_agg(jsonb_build_object(
        'id', id, 'code', code, 'title', title, 'fundedBy', case when source = 'platform' then 'cpse' else 'shop' end,
        'storeName', store_name, 'uses', uses, 'reversedUses', reversed_uses,
        'discountPaise', discount_paise, 'waivedDeliveryPaise', waived_delivery_paise
      ) order by discount_paise + waived_delivery_paise desc, uses desc, id) from (
        select * from coupon_use order by discount_paise + waived_delivery_paise desc, uses desc, id limit 20
      ) top), '[]'::jsonb)
  );
$$;

revoke all on function public.reward_analytics(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.reward_analytics(timestamptz, timestamptz) to service_role;

reset lock_timeout;
