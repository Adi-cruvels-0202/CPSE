/**
 * Coin rules per city (migration 0063), against real Postgres: a city's
 * overrides change the base coins an order earns and the coins checkout lets
 * a customer use; bonuses and coin value stay platform-wide; admins list, set,
 * clear and remove a city's rules, logged and permission-checked.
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

// The test shop is in Ludhiana (flow.openShop).
async function setup(rules = {}) {
  const admin = await flow.newAdmin();
  expectStatus(await call('put', '/admin/rewards/settings', admin.auth, {
    isActive: true, earnCoinsPer100: 2, coinValuePaise: 20, firstOrderBonus: 20,
    redemptionEnabled: true, maxRedeemPercent: 50, minRedeemCoins: 10, ...rules,
  }), 200);
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 50 });
  const customer = await flow.newCustomer();
  return { admin, shop, rice, customer };
}

const setCity = (ctx, city, body) => call('put', '/admin/rewards/city-rules', ctx.admin.auth, { city, ...body });

async function completedOrder(ctx, kg) {
  await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, kg);
  const { order } = expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id }), 201);
  await flow.fulfil(ctx.shop, order.id);
  return order;
}

const ledger = (customerId) => sql(`select kind, coins from reward_ledger where customer_id = $1 order by kind`, [customerId]);
const quote = async (ctx, body = {}) =>
  expectStatus(await call('post', '/checkout/quote', ctx.customer.auth, { storeId: ctx.shop.store.id, fulfilmentMode: 'pickup', ...body }), 200).quote;

describe('earning by city', () => {
  it('the shop’s city sets the base coins; the first-order bonus is unchanged', async () => {
    const ctx = await setup();
    expectStatus(await setCity(ctx, ' Ludhiana ', { earnCoinsPer100: 5, maxCoinsPerOrder: 25 }), 200);
    await completedOrder(ctx, 5); // ₹600 → 5 per ₹100 = 30, capped at 25
    expect(await ledger(ctx.customer.id)).toEqual([{ kind: 'bonus', coins: 20 }, { kind: 'earn', coins: 25 }]);
  });

  it('a city with earning off gives no base coins; another city keeps the platform rules', async () => {
    const ctx = await setup();
    expectStatus(await setCity(ctx, 'Chennai', { earnCoinsPer100: 10 }), 200);
    await completedOrder(ctx, 5);
    expect(await ledger(ctx.customer.id)).toEqual([{ kind: 'bonus', coins: 20 }, { kind: 'earn', coins: 12 }]);

    expectStatus(await setCity(ctx, 'ludhiana', { earningEnabled: false }), 200);
    await completedOrder(ctx, 5);
    expect(await ledger(ctx.customer.id)).toEqual([{ kind: 'bonus', coins: 20 }, { kind: 'earn', coins: 12 }]);
  });

  it('a minimum order set for the city is applied', async () => {
    const ctx = await setup();
    expectStatus(await setCity(ctx, 'Ludhiana', { minOrderPaiseToEarn: 100_000 }), 200);
    await completedOrder(ctx, 5); // ₹600 < ₹1000
    expect(await ledger(ctx.customer.id)).toEqual([{ kind: 'bonus', coins: 20 }]);
  });
});

describe('spending by city', () => {
  it('the city’s limits replace the platform ones at checkout', async () => {
    const ctx = await setup();
    expectStatus(await call('post', `/admin/rewards/wallets/${ctx.customer.id}/adjust`, ctx.admin.auth, { coins: 200, reason: 'Starting coins' }), 200);
    await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 5); // ₹600
    expect((await quote(ctx)).coins.maxRedeemableCoins).toBe(200);

    expectStatus(await setCity(ctx, 'Ludhiana', { maxRedeemCoinsPerOrder: 30 }), 200);
    expect((await quote(ctx)).coins.maxRedeemableCoins).toBe(30);
    expect((await quote(ctx, { redeemCoins: 31 })).blockers.map((b) => b.code)).toEqual(['ABOVE_MAX_REDEEM_COINS']);

    expectStatus(await setCity(ctx, 'Ludhiana', { maxRedeemCoinsPerOrder: null, minOrderPaiseToRedeem: 100_000 }), 200);
    expect((await quote(ctx)).coins.reason).toBe('below_min_order');

    expectStatus(await setCity(ctx, 'Ludhiana', { minOrderPaiseToRedeem: null, redemptionEnabled: false }), 200);
    const off = await quote(ctx, { redeemCoins: 20 });
    expect(off.coins.reason).toBe('programme_off');
    expect(off.blockers.map((b) => b.code)).toEqual(['COINS_UNAVAILABLE']);
  });

  it('a city cannot turn spending on when the platform has it off; a shop with no city uses the platform rules', async () => {
    const ctx = await setup();
    expectStatus(await call('post', `/admin/rewards/wallets/${ctx.customer.id}/adjust`, ctx.admin.auth, { coins: 200, reason: 'Starting coins' }), 200);
    await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 5);
    expectStatus(await setCity(ctx, 'Ludhiana', { redemptionEnabled: true, maxRedeemCoinsPerOrder: 30 }), 200);
    expectStatus(await call('put', '/admin/rewards/settings', ctx.admin.auth, { redemptionEnabled: false }), 200);
    expect((await quote(ctx, { redeemCoins: 20 })).blockers.map((b) => b.code)).toEqual(['COINS_UNAVAILABLE']);

    expectStatus(await call('put', '/admin/rewards/settings', ctx.admin.auth, { redemptionEnabled: true }), 200);
    await sql('update stores set city = null where id = $1', [ctx.shop.store.id]);
    expect((await quote(ctx)).coins.maxRedeemableCoins).toBe(200);
  });

  it('placing the order holds to the city’s limit too', async () => {
    const ctx = await setup();
    expectStatus(await call('post', `/admin/rewards/wallets/${ctx.customer.id}/adjust`, ctx.admin.auth, { coins: 200, reason: 'Starting coins' }), 200);
    expectStatus(await setCity(ctx, 'Ludhiana', { maxRedeemCoinsPerOrder: 30 }), 200);
    await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 5);
    const refused = await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, redeemCoins: 50 });
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain('ABOVE_MAX_REDEEM_COINS');
    expect(await sql('select count(*)::int as n from orders')).toEqual([{ n: 0 }]);
    expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, redeemCoins: 30 }), 201);
    expect(await sql(`select coins from reward_ledger where customer_id = $1 and kind = 'redeem'`, [ctx.customer.id])).toEqual([{ coins: 30 }]);
  });
});

describe('admin', () => {
  it('lists cities with shops, sets, clears and removes a city’s rules, all logged', async () => {
    const ctx = await setup();
    let list = expectStatus(await call('get', '/admin/rewards/city-rules', ctx.admin.auth), 200);
    expect(list).toEqual({ rules: [], cities: [{ city: 'ludhiana', shops: 1 }] });

    const { rule } = expectStatus(await setCity(ctx, 'LUDHIANA', { earnCoinsPer100: 4, redemptionEnabled: false }), 200);
    expect(rule).toMatchObject({ city: 'ludhiana', earnCoinsPer100: 4, redemptionEnabled: false, earningEnabled: null, maxRedeemPercent: null });
    expectStatus(await setCity(ctx, 'ludhiana', { earnCoinsPer100: null }), 200);

    list = expectStatus(await call('get', '/admin/rewards/city-rules', ctx.admin.auth), 200);
    expect(list.rules).toEqual([expect.objectContaining({ city: 'ludhiana', earnCoinsPer100: null, redemptionEnabled: false, shops: 1 })]);

    expectStatus(await call('delete', '/admin/rewards/city-rules?city=Ludhiana', ctx.admin.auth), 200);
    expectStatus(await call('delete', '/admin/rewards/city-rules?city=Ludhiana', ctx.admin.auth), 404);
    expect((await call('get', '/admin/rewards/city-rules', ctx.admin.auth)).body.data.rules).toEqual([]);

    const log = await sql(`select target_label, details from admin_actions where action = 'reward_settings_changed' and target_label like 'Coin rules%' order by created_at`);
    expect(log).toHaveLength(3);
    expect(log[0].details).toMatchObject({ city: 'ludhiana', earnCoinsPer100: { from: null, to: 4 }, redemptionEnabled: { from: null, to: false } });
    expect(log[2].details.removed).toMatchObject({ city: 'ludhiana' });
  });

  it('refuses values out of range, an empty body, and admins without the permission', async () => {
    const ctx = await setup();
    expectStatus(await setCity(ctx, 'Ludhiana', { maxRedeemPercent: 101 }), 422);
    expectStatus(await setCity(ctx, 'Ludhiana', {}), 422);
    expectStatus(await setCity(ctx, 'Ludhiana', { coinValuePaise: 50 }), 422); // stays platform-wide

    const support = await flow.newAdmin();
    await sql(`update platform_admins set role = 'support' where id = $1`, [support.id]);
    expectStatus(await call('put', '/admin/rewards/city-rules', support.auth, { city: 'Ludhiana', earnCoinsPer100: 4 }), 403);
    expectStatus(await call('get', '/admin/rewards/city-rules', ctx.customer.auth), 403);
  });
});
