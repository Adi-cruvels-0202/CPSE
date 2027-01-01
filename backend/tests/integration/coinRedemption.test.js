/**
 * Spending CPSE coins at checkout (migration 0052), against real Postgres:
 * the discount and its limits, coins taken in the same transaction as the
 * order (so two checkouts cannot spend the same coins), coins back when an
 * order is called off, who pays for the discount, shops opting out, and the
 * multi-shop checkout.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
});

const RULES = { redemptionEnabled: true, coinValuePaise: 20, maxRedeemPercent: 50, minRedeemCoins: 10 };

async function setup({ rules = {}, coins = 200 } = {}) {
  const admin = await flow.newAdmin();
  expectStatus(await call('put', '/admin/rewards/settings', admin.auth, { ...RULES, ...rules }), 200);
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 50 });
  const customer = await flow.newCustomer();
  if (coins) expectStatus(await call('post', `/admin/rewards/wallets/${customer.id}/adjust`, admin.auth, { coins, reason: 'Starting coins' }), 200);
  return { admin, shop, rice, customer };
}

const wallet = async (customer) => expectStatus(await call('get', '/me/rewards', customer.auth), 200).wallet;
const quote = async (ctx, body = {}) => expectStatus(await call('post', '/checkout/quote', ctx.customer.auth, { storeId: ctx.shop.store.id, fulfilmentMode: 'pickup', ...body }), 200).quote;

async function cart(ctx, kg = 5) {
  await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, kg);
}

describe('the quote', () => {
  it('offers coins with the most that can be used, and prices them in', async () => {
    const ctx = await setup();
    await cart(ctx, 5); // ₹600 of rice
    const plain = await quote(ctx);
    expect(plain.coins).toMatchObject({ availableCoins: 200, coinValuePaise: 20, canUse: true, maxRedeemableCoins: 200, coinsUsed: 0 });

    const withCoins = await quote(ctx, { redeemCoins: 100 });
    expect(withCoins.coins).toMatchObject({ coinsUsed: 100, discountPaise: 2000 });
    expect(withCoins.totals.discountPaise).toBe(2000);
    expect(withCoins.totals.totalPaise).toBeLessThan(plain.totals.totalPaise);
    expect(withCoins.canPlaceOrder).toBe(true);
  });

  it('holds to every limit', async () => {
    const ctx = await setup({ rules: { maxRedeemPercent: 10, maxRedeemCoinsPerOrder: 25 } });
    await cart(ctx, 5); // ₹600 → 10% = ₹60 = 300 coins; the coin limit 25 is tighter
    expect((await quote(ctx)).coins.maxRedeemableCoins).toBe(25);
    expect((await quote(ctx, { redeemCoins: 26 })).blockers.map((b) => b.code)).toEqual(['ABOVE_MAX_REDEEM_COINS']);
    expect((await quote(ctx, { redeemCoins: 5 })).blockers.map((b) => b.code)).toEqual(['BELOW_MIN_REDEEM_COINS']);
    expect((await quote(ctx, { redeemCoins: 500 })).blockers.map((b) => b.code)).toEqual(['INSUFFICIENT_COINS']);
  });

  it('is unavailable while spending is off, at a shop that opted out, or while paused', async () => {
    const ctx = await setup({ rules: { redemptionEnabled: false } });
    await cart(ctx);
    expect((await quote(ctx, { redeemCoins: 20 })).blockers.map((b) => b.code)).toEqual(['COINS_UNAVAILABLE']);

    expectStatus(await call('put', '/admin/rewards/settings', ctx.admin.auth, { redemptionEnabled: true }), 200);
    expectStatus(await call('put', `/merchant/stores/${ctx.shop.store.id}/rewards`, ctx.shop.merchant, { acceptsCoins: false }), 200);
    const optedOut = await quote(ctx, { redeemCoins: 20 });
    expect(optedOut.coins.reason).toBe('shop_not_participating');
    expect(optedOut.blockers[0].message).toContain('does not accept CPSE coins');

    expectStatus(await call('put', `/merchant/stores/${ctx.shop.store.id}/rewards`, ctx.shop.merchant, { acceptsCoins: true }), 200);
    expectStatus(await call('post', `/admin/rewards/wallets/${ctx.customer.id}/suspend`, ctx.admin.auth, { reason: 'Fraud check' }), 200);
    expect((await quote(ctx, { redeemCoins: 20 })).coins.reason).toBe('suspended');
  });
});

describe('coins need online payment', () => {
  it.each(['cash', 'khata'])('%s: the quote says why, and the order is refused without touching the wallet', async (paymentMethod) => {
    const ctx = await setup();
    await cart(ctx, 5);
    const plain = await quote(ctx, { paymentMethod });
    expect(plain.coins).toMatchObject({ availableCoins: 200, canUse: false, maxRedeemableCoins: 0, reason: 'online_only' });
    expect(plain.canPlaceOrder).toBe(true); // without coins nothing is in the way
    expect((await quote(ctx, { paymentMethod, redeemCoins: 100 })).blockers.map((b) => b.code)).toEqual(['COINS_UNAVAILABLE']);
    const refused = await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, paymentMethod, redeemCoins: 100 });
    expect(refused.status).toBe(422);
    expect(await sql('select id from orders')).toEqual([]);
    expect((await wallet(ctx.customer)).available).toBe(200);
  });

  it('online: they can be used', async () => {
    const ctx = await setup();
    await cart(ctx, 5);
    expect((await quote(ctx, { paymentMethod: 'online', redeemCoins: 100 })).coins).toMatchObject({ canUse: true, coinsUsed: 100, discountPaise: 2000 });
  });
});

describe('placing the order', () => {
  it('takes the coins with the order, records who pays, and shows it to both sides', async () => {
    const ctx = await setup();
    await cart(ctx, 5);
    const q = await quote(ctx, { redeemCoins: 100 });
    const { order } = expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, redeemCoins: 100, expectedTotalPaise: q.totals.totalPaise }), 201);

    expect(await wallet(ctx.customer)).toMatchObject({ available: 100, lifetimeRedeemed: 100 });
    expect(await sql('select coins, discount_paise, platform_paise, merchant_paise, status from reward_funding_records')).toEqual([
      { coins: 100, discount_paise: 2000, platform_paise: 2000, merchant_paise: 0, status: 'pending' },
    ]);
    const mine = expectStatus(await call('get', `/orders/${order.id}`, ctx.customer.auth), 200).order;
    expect(mine.coins).toMatchObject({ used: 100, usedDiscountPaise: 2000 });
    const theirs = expectStatus(await call('get', `/merchant/stores/${ctx.shop.store.id}/orders/${order.id}`, ctx.shop.merchant), 200).order;
    expect(theirs.coins).toEqual({ used: 100, discountPaise: 2000 });
    const shopView = expectStatus(await call('get', `/merchant/stores/${ctx.shop.store.id}/rewards`, ctx.shop.merchant), 200);
    expect(shopView.redemptions).toEqual([expect.objectContaining({ coins: 100, paidByPlatformPaise: 2000, paidByShopPaise: 0 })]);
  });

  it('a replayed order does not take coins twice', async () => {
    const ctx = await setup();
    await cart(ctx, 5);
    const body = { storeId: ctx.shop.store.id, redeemCoins: 50 };
    expectStatus(await flow.placeOrder(ctx.customer, body, { idempotencyKey: 'same-key' }), 201);
    const again = await flow.placeOrder(ctx.customer, body, { idempotencyKey: 'same-key' });
    expect([200, 201]).toContain(again.status);
    expect((await wallet(ctx.customer)).available).toBe(150);
  });

  it('a cancelled order gives the coins back; the discount is marked reversed', async () => {
    const ctx = await setup();
    await cart(ctx, 5);
    const { order } = expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, redeemCoins: 100 }), 201);
    expectStatus(await call('post', `/orders/${order.id}/cancel`, ctx.customer.auth, {}), 200);
    expect(await wallet(ctx.customer)).toMatchObject({ available: 200, lifetimeRedeemed: 0 });
    expect(await sql('select status from reward_funding_records')).toEqual([{ status: 'reversed' }]);
  });

  it('two checkouts racing for the same coins: one wins, the other places nothing', async () => {
    const ctx = await setup({ coins: 100 });
    await cart(ctx, 5);
    // A second shop so the second order has its own cart.
    const other = await flow.openShop({ name: 'Other Shop' });
    await flow.publish(other);
    const otherRice = await flow.addRice(other, { stock1kg: 50 });
    await flow.addToCart(ctx.customer, other.store.id, otherRice.product.id, otherRice.kg.id, 5);

    const [a, b] = await Promise.all([
      flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, redeemCoins: 100 }),
      flow.placeOrder(ctx.customer, { storeId: other.store.id, redeemCoins: 100 }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 422]);
    const loser = a.status === 422 ? a : b;
    expect(loser.body.error.code).toBe('INSUFFICIENT_COINS');
    expect(await sql('select count(*)::int as n from orders')).toEqual([{ n: 1 }]);
    expect((await wallet(ctx.customer)).available).toBe(0);
  });

  it('a shop that funds part of the discount has its share recorded', async () => {
    const ctx = await setup();
    await sql('insert into store_reward_participation (store_id, accepts_coins, merchant_funded_percent) values ($1, true, 25)', [ctx.shop.store.id]);
    await cart(ctx, 5);
    expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, redeemCoins: 100 }), 201);
    expect(await sql('select platform_paise, merchant_paise from reward_funding_records')).toEqual([{ platform_paise: 1500, merchant_paise: 500 }]);
  });
});

describe('multi-shop checkout', () => {
  async function twoShops(coins = 200) {
    const ctx = await setup({ coins });
    const other = await flow.openShop({ name: 'Other Shop' });
    await flow.publish(other);
    const otherRice = await flow.addRice(other, { stock1kg: 50 });
    await cart(ctx, 5);
    await flow.addToCart(ctx.customer, other.store.id, otherRice.product.id, otherRice.kg.id, 5);
    return { ...ctx, other };
  }

  it('uses coins on each shop, never more than the wallet in total, in one transaction', async () => {
    const ctx = await twoShops(150);
    const shops = (a, b) => [
      { storeId: ctx.shop.store.id, fulfilmentMode: 'pickup', redeemCoins: a },
      { storeId: ctx.other.store.id, fulfilmentMode: 'pickup', redeemCoins: b },
    ];
    const tooMany = expectStatus(await call('post', '/checkout/group/quote', ctx.customer.auth, { shops: shops(100, 100) }), 200).quote;
    expect(tooMany.canPlaceOrder).toBe(false);
    expect(tooMany.blockers.map((b) => b.code)).toContain('INSUFFICIENT_COINS');

    const ok = expectStatus(await call('post', '/checkout/group/quote', ctx.customer.auth, { shops: shops(100, 50) }), 200).quote;
    expect(ok.canPlaceOrder).toBe(true);
    expect(ok.coinsUsed).toBe(150);

    const placed = await call('post', '/orders/group', ctx.customer.auth, {
      shops: shops(100, 50).map((s, i) => ({ ...s, expectedTotalPaise: ok.shops[i].totals.totalPaise })),
      paymentMethod: 'online',
      expectedTotalPaise: ok.totals.totalPaise,
    }, { 'Idempotency-Key': 'group-key-1' });
    expect(placed.status).toBe(201);
    expect((await wallet(ctx.customer)).available).toBe(0);
    expect((await sql('select coins from reward_funding_records order by coins desc')).map((r) => r.coins)).toEqual([100, 50]);
    // Each child order keeps its lines' coin shares (migration 0062).
    const lineShares = await sql(`select o.coin_discount_paise as total, sum(i.coin_discount_paise)::int as lines
      from orders o join order_items i on i.order_id = o.id group by o.id order by o.coin_discount_paise desc`);
    expect(lineShares).toEqual([{ total: 2000, lines: 2000 }, { total: 1000, lines: 1000 }]);
    const [parent] = await sql('select amount_paise from payments where checkout_group_id is not null');
    expect(parent.amount_paise).toBe(ok.totals.totalPaise);
  });
});

describe('items that cannot be paid for with coins (migration 0058)', () => {
  /** Rice (₹120/kg, 5% tax) plus cigarettes (₹200 a pack, 28% tax) in a Tobacco category. */
  async function withTobacco({ coins = 5000, rules = {} } = {}) {
    const ctx = await setup({ coins, rules });
    const storeUrl = `/merchant/stores/${ctx.shop.store.id}`;
    const { category } = expectStatus(await call('post', `${storeUrl}/categories`, ctx.shop.merchant, { name: 'Tobacco' }), 201);
    const { product } = expectStatus(await call('post', `${storeUrl}/products`, ctx.shop.merchant, {
      name: 'Cigarettes', unit: 'pcs', taxPercent: 28, categoryId: category.id,
      variants: [{ name: 'Pack', sku: 'CIG-1', pricePaise: 20000, openingQuantity: 20 }],
    }), 201);
    await cart(ctx, 5); // ₹600 of rice
    await flow.addToCart(ctx.customer, ctx.shop.store.id, product.id, product.variants[0].id, 2); // ₹400 of cigarettes
    return { ...ctx, storeUrl, category, cigarettes: product };
  }
  const lineFor = (q, productId) => q.lines.find((line) => line.productId === productId);

  it('a product marked "no coins": coins cap on the other items and never discount it', async () => {
    const ctx = await withTobacco();
    const before = await quote(ctx);
    // 50% of ₹1,000 = ₹500 = 2,500 coins while everything may take coins.
    expect(before.coins).toMatchObject({ maxRedeemableCoins: 2500, excludedItemIds: [], eligibleValuePaise: 100000 });

    const updated = expectStatus(await call('patch', `${ctx.storeUrl}/products/${ctx.cigarettes.id}`, ctx.shop.merchant, { coinsExcluded: true }), 200);
    expect(updated.product.coinsExcluded).toBe(true);

    const plain = await quote(ctx);
    const cigLine = lineFor(plain, ctx.cigarettes.id);
    // Only the rice counts now: 50% of ₹600 = ₹300 = 1,500 coins.
    expect(plain.coins).toMatchObject({ maxRedeemableCoins: 1500, excludedItemIds: [cigLine.id], eligibleValuePaise: 60000 });
    expect((await quote(ctx, { redeemCoins: 1501 })).blockers.map((b) => b.code)).toEqual(['ABOVE_MAX_REDEEM_COINS']);

    const used = await quote(ctx, { redeemCoins: 1500 });
    expect(used.coins).toMatchObject({ coinsUsed: 1500, discountPaise: 30000 });
    expect(lineFor(used, ctx.cigarettes.id)).toMatchObject({ discountPaise: 0, taxPaise: cigLine.taxPaise });
    expect(lineFor(used, ctx.rice.product.id).discountPaise).toBe(30000);

    const { order } = expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, redeemCoins: 1500, expectedTotalPaise: used.totals.totalPaise }), 201);
    const items = await sql('select product_id, discount_paise, tax_paise from order_items where order_id = $1', [order.id]);
    expect(items.find((i) => i.product_id === ctx.cigarettes.id)).toMatchObject({ discount_paise: 0, tax_paise: cigLine.taxPaise });
    expect(items.find((i) => i.product_id === ctx.rice.product.id).discount_paise).toBe(30000);
    expect(await sql('select coins, discount_paise from reward_funding_records')).toEqual([{ coins: 1500, discount_paise: 30000 }]);
  });

  it('a category marked "no coins" covers its products; a cart of only those cannot use coins', async () => {
    const ctx = await withTobacco();
    const saved = expectStatus(await call('patch', `${ctx.storeUrl}/categories/${ctx.category.id}`, ctx.shop.merchant, { coinsExcluded: true }), 200);
    expect(saved.category.coinsExcluded).toBe(true);
    expect((await quote(ctx)).coins).toMatchObject({ maxRedeemableCoins: 1500, eligibleValuePaise: 60000 });

    // Take the rice out: only cigarettes left.
    const riceLine = lineFor(await quote(ctx), ctx.rice.product.id);
    expectStatus(await call('delete', `/cart/items/${riceLine.id}`, ctx.customer.auth), 200);
    const onlyTobacco = await quote(ctx, { redeemCoins: 100 });
    expect(onlyTobacco.coins).toMatchObject({ canUse: false, reason: 'items_excluded', coinsUsed: 0 });
    expect(onlyTobacco.blockers[0]).toMatchObject({ code: 'COINS_UNAVAILABLE', message: expect.stringContaining('None of the items') });
  });

  it('with a platform coupon too: every line discount adds up to the order discount, coins only on the rice', async () => {
    const ctx = await withTobacco();
    expectStatus(await call('patch', `${ctx.storeUrl}/products/${ctx.cigarettes.id}`, ctx.shop.merchant, { coinsExcluded: true }), 200);
    expectStatus(await call('post', '/admin/coupons', ctx.admin.auth, { code: 'FLAT100', title: '₹100 off', discountType: 'flat', amountOffPaise: 10000, minOrderPaise: 0 }), 201);
    const q = await quote(ctx, { couponCode: 'FLAT100' });
    // ₹100 spreads 60/40 over ₹600 of rice and ₹400 of cigarettes; coins cap on the rice's ₹540: 50% = ₹270 = 1,350 coins.
    expect(q.coins).toMatchObject({ eligibleValuePaise: 54000, maxRedeemableCoins: 1350 });
    const used = await quote(ctx, { couponCode: 'FLAT100', redeemCoins: 1350 });
    expect(used.canPlaceOrder).toBe(true);
    expect(lineFor(used, ctx.cigarettes.id).discountPaise).toBe(4000);
    expect(lineFor(used, ctx.rice.product.id).discountPaise).toBe(6000 + 27000);

    const { order } = expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, couponCode: 'FLAT100', redeemCoins: 1350, expectedTotalPaise: used.totals.totalPaise }), 201);
    const [{ discount_paise: orderDiscount, coin_discount_paise: coinDiscount, total_paise: total }] = await sql('select discount_paise, coin_discount_paise, total_paise from orders where id = $1', [order.id]);
    const [{ sum }] = await sql('select sum(discount_paise)::int as sum from order_items where order_id = $1', [order.id]);
    expect(sum).toBe(orderDiscount);
    expect(orderDiscount).toBe(10000 + 27000);
    expect(coinDiscount).toBe(27000);
    expect(total).toBe(used.totals.totalPaise);
  });

  it('turning an exclusion on after the quote refuses the order rather than honouring the old quote', async () => {
    const ctx = await withTobacco();
    const q = await quote(ctx, { redeemCoins: 2500 });
    expect(q.canPlaceOrder).toBe(true);
    expectStatus(await call('patch', `${ctx.storeUrl}/products/${ctx.cigarettes.id}`, ctx.shop.merchant, { coinsExcluded: true }), 200);
    const placed = await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, redeemCoins: 2500, expectedTotalPaise: q.totals.totalPaise });
    expect(placed.status).toBe(422);
    expect((await wallet(ctx.customer)).available).toBe(5000);
  });

  it('each shop in a multi-shop checkout follows its own exclusions', async () => {
    const ctx = await withTobacco({ coins: 5000 });
    expectStatus(await call('patch', `${ctx.storeUrl}/products/${ctx.cigarettes.id}`, ctx.shop.merchant, { coinsExcluded: true }), 200);
    const other = await flow.openShop({ name: 'Other Shop' });
    await flow.publish(other);
    const otherRice = await flow.addRice(other, { stock1kg: 50 });
    await flow.addToCart(ctx.customer, other.store.id, otherRice.product.id, otherRice.kg.id, 5);

    const q = expectStatus(await call('post', '/checkout/group/quote', ctx.customer.auth, {
      shops: [
        { storeId: ctx.shop.store.id, fulfilmentMode: 'pickup' },
        { storeId: other.store.id, fulfilmentMode: 'pickup' },
      ],
    }), 200).quote;
    const [mine, theirs] = q.shops;
    expect(mine.coins).toMatchObject({ maxRedeemableCoins: 1500, eligibleValuePaise: 60000 });
    expect(theirs.coins).toMatchObject({ maxRedeemableCoins: 1500, excludedItemIds: [], eligibleValuePaise: 60000 });
  });
});
