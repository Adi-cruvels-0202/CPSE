/**
 * Admin → Finance (spec §4.3), against real Postgres: who funded discounts,
 * the per-shop settlement, vouchers, rider pay vs payouts, delivery money and
 * payments, by India dates; permissions, limits and the CSV.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql, createUser } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
});

// 10–11 Dec, India time. 9 Dec 23:00 IST = 9 Dec 17:30 UTC (outside); 11 Dec 23:30 IST = 11 Dec 18:00 UTC (inside).
const IN = '2026-12-10T06:00:00Z';
const LATE_IN = '2026-12-11T18:00:00Z';
const BEFORE = '2026-12-09T17:30:00Z';
const RANGE = { from: '2026-12-10', to: '2026-12-11' };

const finance = async (auth, query = RANGE) => call('get', `/admin/finance/reconciliation?${new URLSearchParams(query)}`, auth);

async function orders(shop, customer, product, n) {
  const list = [];
  for (let i = 0; i < n; i += 1) {
    await flow.addToCart(customer, shop.store.id, product.product.id, product.variant.id, 1);
    list.push(expectStatus(await flow.placeOrder(customer, { storeId: shop.store.id }), 201).order);
  }
  return list;
}

const funding = (order, shop, customer, { coins, discount, cpse, status = 'pending', at = IN }) =>
  sql(`insert into reward_funding_records (order_id, store_id, customer_id, coins, discount_paise, platform_paise, merchant_paise, status, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [order.id, shop.store.id, customer.id, coins, discount, cpse, discount - cpse, status, at]);

async function setup() {
  const admin = await flow.newAdmin();
  const shopA = await flow.openShop({ name: '=HYPERLINK Kirana' });
  await flow.publish(shopA);
  const shopB = await flow.openShop({ name: 'Gupta Stores' });
  await flow.publish(shopB);
  const dalA = await flow.addSimpleProduct(shopA, { stock: 50 });
  const dalB = await flow.addSimpleProduct(shopB, { stock: 50 });
  const customer = await flow.newCustomer();
  const a = await orders(shopA, customer, dalA, 5);
  const b = await orders(shopB, customer, dalB, 2);
  return { admin, shopA, shopB, customer, a, b };
}

describe('finance reconciliation', () => {
  it('splits who funded each discount and settles per shop', async () => {
    const ctx = await setup();
    const { shopA, shopB, customer, a, b } = ctx;
    // Coin discounts: A has two in range (one settled) and one called off; B one late on the 11th; one before the range.
    await funding(a[0], shopA, customer, { coins: 100, discount: 2000, cpse: 2000 });
    await funding(a[1], shopA, customer, { coins: 50, discount: 1000, cpse: 600, status: 'settled' });
    await funding(a[2], shopA, customer, { coins: 30, discount: 600, cpse: 600, status: 'reversed' });
    await funding(b[0], shopB, customer, { coins: 40, discount: 800, cpse: 400, at: LATE_IN });
    await funding(a[3], shopA, customer, { coins: 10, discount: 200, cpse: 200, at: BEFORE });

    // A CPSE coupon used at shop B (and one called off), and a shop coupon that CPSE does not pay for.
    const [platform] = await sql(`insert into coupons (store_id, code, title, discount_type, amount_off_paise, source) values (null, 'CPSE50', 'CPSE 50', 'flat', 5000, 'platform') returning id`);
    await sql(`insert into coupon_redemptions (coupon_id, order_id, customer_id, store_id, discount_paise, waived_delivery_paise, created_at)
               values ($1, $2, $3, $4, 5000, 2500, $5)`, [platform.id, b[1].id, customer.id, shopB.store.id, IN]);
    // Free delivery on an order a CPSE delivery carried: a fee CPSE gave up, not the shop's.
    expectStatus(await call('get', '/admin/delivery/providers', ctx.admin.auth), 200);
    await sql(`insert into delivery_requests (order_id, store_id, status, provider, pickup_lat, pickup_lng, distance_km, customer_fee_paise, pickup_otp, drop_otp, created_at, delivered_at)
               values ($1, $2, 'delivered', 'own_fleet', 30.9, 75.85, 2, 0, '1111', '2222', $3, $3)`, [a[4].id, shopA.store.id, IN]);
    await sql(`insert into coupon_redemptions (coupon_id, order_id, customer_id, store_id, discount_paise, waived_delivery_paise, created_at)
               values ($1, $2, $3, $4, 1000, 2000, $5)`, [platform.id, a[4].id, customer.id, shopA.store.id, IN]);
    await sql(`insert into coupon_redemptions (coupon_id, order_id, customer_id, store_id, discount_paise, status, reversed_at, created_at)
               values ($1, $2, $3, $4, 9999, 'reversed', now(), $5)`, [platform.id, a[2].id, customer.id, shopA.store.id, IN]);

    // Campaign coins: CPSE pays 300 coins; shop A's own campaign gave 100 coins (₹20 at 20 paise).
    const ledger = async (key) => (await sql(
      `insert into reward_ledger (customer_id, kind, coins, available_after, pending_after, reason, idempotency_key)
       values ($1, 'bonus', 1, 0, 1, 'Campaign coins', $2) returning id`, [customer.id, key]))[0];
    const campaign = async (storeId) => (await sql(
      `insert into reward_campaigns (name, kind, bonus_coins, budget_coins, starts_at, ends_at, created_by_type, store_id)
       values ('Bonus', 'bonus', 100, 10000, '2026-12-01', '2026-12-31', $1, $2) returning id`, [storeId ? 'merchant' : 'admin', storeId]))[0].id;
    const cpseCampaign = await campaign(null);
    const shopCampaign = await campaign(shopA.store.id);
    const grant = async (campaignId, key, coins, funder, at = IN) => {
      const entry = await ledger(key);
      await sql(`insert into reward_campaign_grants (campaign_id, ledger_entry_id, customer_id, store_id, funded_by_store_id, coins, coin_value_paise, value_paise, created_at)
                 values ($1, $2, $3, $4, $5, $6, 20, $6 * 20, $7)`, [campaignId, entry.id, customer.id, shopA.store.id, funder, coins, at]);
      return entry.id;
    };
    await grant(cpseCampaign, 'g1', 300, null);
    const g2 = await grant(shopCampaign, 'g2', 100, shopA.store.id);
    // 40 of them taken back after a refund.
    await sql(`insert into reward_ledger (customer_id, kind, coins, available_after, pending_after, reason, idempotency_key, reference_entry_id)
               values ($1, 'reversal', 40, 0, 0, 'Order refunded', 'rev-g2', $2)`, [customer.id, g2]);
    await grant(shopCampaign, 'g3', 999, shopA.store.id, BEFORE);

    const f = expectStatus(await finance(ctx.admin.auth), 200).finance;
    expect(f.range).toEqual(RANGE);
    expect(f.truncated).toBe(false);
    expect(f.discounts.coins).toEqual({ orders: 3, coins: 190, discountPaise: 3800, cpsePaise: 3000, shopPaise: 800, reversedOrders: 1 });
    expect(f.discounts.cpseCoupons).toEqual({ uses: 2, discountPaise: 6000, shopDeliveryWaivedPaise: 2500, cpseDeliveryWaivedPaise: 2000 });
    expect(f.discounts.campaignCoins).toEqual({
      cpse: { grants: 1, coins: 300, coinsTakenBack: 0, valuePaise: 6000 },
      shops: { grants: 1, coins: 100, coinsTakenBack: 40, valuePaise: 1200 },
    });
    // CPSE campaign coins are a liability, not a discount yet; free delivery on a CPSE delivery is in the delivery figures.
    expect(f.discounts.cpseFundedPaise).toBe(3000 + 6000 + 2500);
    expect(f.discounts.shopFundedPaise).toBe(800 + 1200);

    const byName = Object.fromEntries(f.shops.map((s) => [s.storeName, s]));
    expect(byName['=HYPERLINK Kirana']).toMatchObject({ orders: 2, coinDiscountPaise: 3000, cpseCoinPaise: 2600, shopCoinPaise: 400, cpseCouponPaise: 1000, shopCampaignPaise: 1200, netDiscountFundingPaise: 2400 });
    expect(byName['Gupta Stores']).toMatchObject({ orders: 1, cpseCoinPaise: 400, cpseCouponPaise: 7500, shopCampaignPaise: 0, netDiscountFundingPaise: 7900 });
    expect(f.shops[0].storeName).toBe('Gupta Stores'); // largest amount to settle first

    // The CSV: same rows, rupees, formula-looking names escaped.
    const res = await call('get', `/admin/finance/reconciliation/shops.csv?${new URLSearchParams(RANGE)}`, ctx.admin.auth);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    const lines = res.text.trim().split('\r\n');
    expect(lines[0]).toBe('shop,orders_with_coins,coin_discount_rupees,cpse_coin_share_rupees,shop_coin_share_rupees,cpse_coupon_rupees,shop_campaign_coins_rupees,net_discount_funding_rupees');
    expect(lines[1]).toBe('Gupta Stores,1,8.00,4.00,4.00,75.00,0.00,79.00');
    expect(lines[2]).toBe("'=HYPERLINK Kirana,2,30.00,26.00,4.00,10.00,12.00,24.00");
    expect(res.text).not.toMatch(/Asha/);
  });

  it('adds up vouchers, rider pay against payouts, delivery money and payments', async () => {
    const ctx = await setup();
    const { shopA, customer, a } = ctx;

    // The partner list is created the first time it is read.
    expectStatus(await call('get', '/admin/delivery/providers', ctx.admin.auth), 200);
    // Vouchers: one issued (₹500 for 2,600 coins at 20 paise), one failed, one before the range.
    const [brand] = await sql(`insert into voucher_brands (provider, provider_brand_id, name, denominations_paise) values ('mock', 'b1', 'Books', '{50000}') returning id`);
    const voucher = (status, at, key) => sql(
      `insert into voucher_orders (customer_id, brand_id, provider, brand_name, denomination_paise, coins, coin_value_paise, status, idempotency_key, code, failure_reason, created_at)
       values ($1, $2, 'mock', 'Books', 50000, 2600, 20, $3, $4, case when $3 = 'issued' then 'CODE' end, case when $3 = 'failed' then 'Out of stock' end, $5)`,
      [customer.id, brand.id, status, key, at]);
    await voucher('issued', IN, 'v1');
    await voucher('failed', IN, 'v2');
    await voucher('issued', BEFORE, 'v3');

    // A rider: 50 + 30 earned in range (one line paid), a payout, and an older unpaid line.
    const riderId = await createUser({ fullName: 'Pay Rider', phone: '+919800000011' });
    await sql(`insert into riders (id, full_name, phone, vehicle_type, status) values ($1, 'Pay Rider', '9800000011', 'scooter', 'approved')`, [riderId]);
    const request = async (order, at, extra = {}) => (await sql(
      `insert into delivery_requests (order_id, store_id, status, provider, rider_id, pickup_lat, pickup_lng, distance_km, customer_fee_paise, provider_cost_paise, pickup_otp, drop_otp, created_at, delivered_at)
       values ($1, $2, 'delivered', $3, $4, 30.9, 75.85, 2.5, $5, $6, '1111', '2222', $7, $7::timestamptz + interval '30 minutes') returning id`,
      [order.id, shopA.store.id, extra.provider ?? 'own_fleet', extra.provider ? null : riderId, extra.fee ?? 3000, extra.cost ?? null, at]))[0].id;
    const own = await request(a[0], IN);
    await request(a[1], IN, { provider: 'rapido', fee: 4000, cost: 6000 });
    const old = await request(a[2], BEFORE);
    const [payout] = await sql(`insert into rider_payouts (rider_id, amount_paise, earnings_count, reference, created_at) values ($1, 5000, 1, 'UTR1', $2) returning id`, [riderId, LATE_IN]);
    await sql(`insert into rider_earnings (rider_id, request_id, kind, amount_paise, payout_id, created_at) values ($1, $2, 'delivery', 5000, $3, $4)`, [riderId, own, payout.id, IN]);
    await sql(`insert into rider_earnings (rider_id, request_id, kind, amount_paise, created_at) values ($1, $2, 'cancellation', 3000, $3)`, [riderId, own, IN]);
    await sql(`insert into rider_earnings (rider_id, request_id, kind, amount_paise, created_at) values ($1, $2, 'delivery', 4000, $3)`, [riderId, old, BEFORE]);
    // A second rider left ₹3 below zero by a correction: never netted against the first rider.
    const other = await createUser({ fullName: 'Other Rider', phone: '+919800000012' });
    await sql(`insert into riders (id, full_name, phone, vehicle_type, status) values ($1, 'Other Rider', '9800000012', 'bicycle', 'approved')`, [other]);
    await sql(`insert into rider_earnings (rider_id, kind, amount_paise, note, adjustment_key, created_at) values ($1, 'adjustment', -300, 'Overpaid last week', 'adj-1', $2)`, [other, BEFORE]);

    // Payments: a paid single order, a combined charge with its two allocations (counted once), and a pending one.
    const pay = (fields, values) => sql(`insert into payments (${fields}) values (${values.map((_, i) => `$${i + 1}`).join(', ')}) returning id`, values);
    await pay('order_id, provider, amount_paise, status, paid_at', [a[0].id, 'mock', 10000, 'paid', IN]);
    const [group] = await sql(`insert into checkout_groups (customer_id, idempotency_key, payment_method, total_paise) values ($1, 'grp-1', 'online', 30000) returning id`, [customer.id]);
    {
      const [parent] = await pay('checkout_group_id, provider, amount_paise, status, paid_at', [group.id, 'mock', 30000, 'paid', IN]);
      await pay('order_id, parent_payment_id, provider, amount_paise, status, paid_at', [a[1].id, parent.id, 'mock', 20000, 'paid', IN]);
      await pay('order_id, parent_payment_id, provider, amount_paise, status, paid_at', [a[2].id, parent.id, 'mock', 10000, 'paid', IN]);
    }
    const [pending] = await pay('order_id, provider, amount_paise, status', [a[3].id, 'mock', 7000, 'pending']);
    void pending;
    // Cash taken at the counter and khata credit: not online money.
    const [cashPay] = await pay('order_id, provider, amount_paise, status, paid_at', [a[4].id, 'cash', 9000, 'paid', IN]);
    await pay('order_id, provider, amount_paise, status, paid_at', [ctx.b[0].id, 'khata', 6000, 'paid', IN]);
    const [single] = await sql(`select id from payments where order_id = $1`, [a[0].id]);
    // A refund that failed and was tried again (the retry is the ₹25 one below), and one completed after the range.
    await sql(`insert into refunds (order_id, payment_id, store_id, customer_id, amount_paise, method, provider, status, initiated_by, failure_reason, failed_at, created_at)
               values ($1, $2, $3, $4, 2500, 'provider', 'mock', 'failed', 'store', 'Gateway timeout', $5, $5)`, [a[0].id, single.id, shopA.store.id, customer.id, IN]);
    await sql(`insert into refunds (order_id, payment_id, store_id, customer_id, amount_paise, method, status, initiated_by, refunded_at, created_at)
               values ($1, $2, $3, $4, 800, 'cash', 'refunded', 'store', '2026-12-12T10:00:00Z', $5)`, [a[4].id, cashPay.id, shopA.store.id, customer.id, IN]);
    await sql(`insert into refunds (order_id, payment_id, store_id, customer_id, amount_paise, method, provider, status, initiated_by, refunded_at, created_at)
               values ($1, $2, $3, $4, 2500, 'provider', 'mock', 'refunded', 'store', $5, $5)`, [a[0].id, single.id, shopA.store.id, customer.id, IN]);
    await sql(`insert into refunds (order_id, payment_id, store_id, customer_id, amount_paise, method, provider, status, initiated_by, kind, created_at)
               values ($1, $2, $3, $4, 1000, 'provider', 'mock', 'processing', 'customer', 'adjustment', $5)`, [a[0].id, single.id, shopA.store.id, customer.id, IN]);

    const f = expectStatus(await finance(ctx.admin.auth), 200).finance;
    expect(f.vouchers).toEqual({
      issued: { count: 1, faceValuePaise: 50000, coinValuePaise: 52000 },
      issuing: { count: 0, faceValuePaise: 0, coinValuePaise: 0 },
      failed: { count: 1, faceValuePaise: 50000, coinValuePaise: 52000 },
      providerCostKnown: false,
    });
    expect(f.riders).toMatchObject({ earnedPaise: 8000, paidOutPaise: 5000, payouts: 1, unpaidNowPaise: 7000, ridersOwed: 1, ridersBelowZero: { count: 1, amountPaise: 300 } });
    expect(f.riders.byKind.delivery).toBe(5000);
    expect(f.delivery).toMatchObject({ customerFeePaise: 7000, partnerCostPaise: 6000, partnerCostAtRiskPaise: 0 });
    expect(f.delivery.marginPaise).toBe(f.delivery.customerFeePaise - f.delivery.partnerCostPaise - f.delivery.riderPayPaise);
    expect(f.payments.online).toEqual({ count: 2, amountPaise: 40000, byProvider: { mock: { count: 2, amountPaise: 40000 } } });
    expect(f.payments.cash).toEqual({ count: 1, amountPaise: 9000 });
    expect(f.payments.khata).toEqual({ count: 1, amountPaise: 6000 });
    expect(f.payments.refunded).toEqual({ count: 1, amountPaise: 2500, byMethod: { provider: 2500 } });
    expect(f.payments.refundsFailed).toEqual({ count: 0, amountPaise: 0 });
    expect(f.payments.refundsOpenNow).toEqual({ count: 1, amountPaise: 1000 });
    // The cash refund completed on the 12th belongs to that day.
    const next = expectStatus(await finance(ctx.admin.auth, { from: '2026-12-12', to: '2026-12-12' }), 200).finance;
    expect(next.payments.refunded).toEqual({ count: 1, amountPaise: 800, byMethod: { cash: 800 } });
  });

  it('is only for admins who may see reconciliation, and checks the dates', async () => {
    const ctx = await setup();
    const support = await flow.newAdmin({ fullName: 'Support Person' });
    await sql(`update platform_admins set role = 'support' where id = $1`, [support.id]);
    expect((await finance(support.auth)).status).toBe(403);
    expect((await finance(ctx.customer.auth)).status).toBe(403);
    expect((await call('get', `/admin/finance/reconciliation/shops.csv?${new URLSearchParams(RANGE)}`, support.auth)).status).toBe(403);
    expect((await finance(ctx.admin.auth, { from: '2026-12-11', to: '2026-12-10' })).status).toBe(422);
    expect((await finance(ctx.admin.auth, { from: '2026-09-01', to: '2026-12-31' })).status).toBe(422);
    expect((await finance(ctx.admin.auth, { from: '2026-02-30', to: '2026-03-01' })).status).toBe(422);
    expect((await finance(ctx.admin.auth, { from: 'yesterday', to: '2026-12-11' })).status).toBe(422);
    // An empty range is all zeros, not an error.
    const empty = expectStatus(await finance(ctx.admin.auth, { from: '2027-01-01', to: '2027-01-02' }), 200).finance;
    expect(empty.shops).toEqual([]);
    expect(empty.discounts.cpseFundedPaise).toBe(0);
  });
});
