/**
 * Paying shops (migration 0070), against real Postgres and a stand-in for
 * RazorpayX built from its public documentation. This proves OUR side: what a
 * shop is owed, that money leaves the balance once and comes back once, and
 * that a lost answer never pays twice. It does not prove RazorpayX's side.
 */
import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const { env, loadEnv } = await import('../../src/config/env.js');
const { runMerchantPayouts } = await import('../../src/modules/payouts/payoutRun.service.js');
const { api, url } = await import('../helpers/app.js');
const flow = await import('./flow.js');
const { call, expectStatus } = flow;

const HOOK_SECRET = 'payout-hook-secret-1234';
const ACCOUNT = '7878780080316316';
const NUMBER = '50100123456789';
const before = { ...env };
const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

/** RazorpayX, as documented. */
function fakeRazorpayX() {
  const state = { payments: {}, payouts: [], accounts: [], calls: [], loseAnswer: null, down: false, status: 'processing', refuse: null };
  const id = (prefix) => `${prefix}_${crypto.randomBytes(7).toString('hex')}`;
  const bad = (description, field) => [400, { error: { code: 'BAD_REQUEST_ERROR', description, field } }];
  function route(method, path, query, body, headers) {
    let m;
    if (method === 'POST' && path === '/contacts') return [201, { id: id('cont') }];
    if (method === 'POST' && path === '/fund_accounts') {
      if (state.refuse) return bad(state.refuse);
      state.accounts.push({ id: id('fa'), ...body });
      return [201, { id: state.accounts.at(-1).id }];
    }
    if (method === 'POST' && path === '/payouts') {
      if (state.refuse) return bad(state.refuse, state.refuseField);
      const key = headers['x-payout-idempotency'];
      const again = state.payouts.find((p) => p.key === key);
      if (again) return again.account_number === body.account_number ? [200, again] : bad('Different request body sent for the same Idempotency Key.');
      const payout = { id: id('pout'), key, ...body, status: state.status, utr: null, status_details: { description: '' } };
      state.payouts.push(payout);
      return [200, payout];
    }
    if ((m = /^\/payments\/(\w+)$/.exec(path))) return state.payments[m[1]] ? [200, state.payments[m[1]]] : bad('The id provided does not exist');
    if (method === 'GET' && path === '/payouts') return [200, { items: state.payouts.filter((p) => p.reference_id === query.get('reference_id') && p.account_number === query.get('account_number')) }];
    if ((m = /^\/payouts\/(\w+)$/.exec(path))) return [200, state.payouts.find((p) => p.id === m[1])];
    throw new Error(`Unexpected RazorpayX call ${method} ${path}`);
  }
  state.fetch = async (target, init) => {
    const u = new URL(target);
    expect(u.origin).toBe('https://api.razorpay.com');
    const path = u.pathname.replace('/v1', '');
    state.calls.push(`${init.method} ${path}`);
    if (state.down) throw new Error('connection refused');
    const [status, json] = route(init.method, path, u.searchParams, init.body ? JSON.parse(init.body) : null, init.headers);
    if (state.loseAnswer?.test(`${init.method} ${path}`)) {
      state.loseAnswer = null;
      throw new Error('socket hang up');
    }
    return new Response(JSON.stringify(json), { status });
  };
  return state;
}

let x;
beforeEach(async () => {
  await resetDatabase();
  await sql('insert into merchant_payout_settings (id) values (1)'); // the row 0070 creates
  x = fakeRazorpayX();
  vi.stubGlobal('fetch', x.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of Object.keys(env)) if (!(key in before)) delete env[key];
  Object.assign(env, before);
});
const useRazorpayX = (mode = 'test') =>
  Object.assign(env, { PAYOUT_PROVIDER: 'razorpayx', RAZORPAYX_KEY_ID: `rzp_${mode}_abc`, RAZORPAYX_KEY_SECRET: 'x-key-secret', RAZORPAYX_ACCOUNT_NUMBER: ACCOUNT, RAZORPAYX_WEBHOOK_SECRET: HOOK_SECRET });

const RULES = { isEnabled: true, commissionBps: 0, commissionTaxBps: 0, holdDays: 0, minPayoutPaise: 100 };
const BANK = { kind: 'bank', holderName: 'Ramesh Sharma', accountNumber: NUMBER, ifsc: 'hdfc0000053' };

async function setup({ rules = {}, account = true, delivery = true } = {}) {
  const admin = await flow.newAdmin();
  const shop = await flow.openShop({ delivery });
  await flow.publish(shop);
  const dal = await flow.addSimpleProduct(shop, { pricePaise: 20000, stock: 1000 });
  const customer = await flow.newCustomer();
  expectStatus(await call('put', '/admin/payouts/settings', admin.auth, { ...RULES, ...rules }), 200);
  await sql(`update merchant_payout_settings set starts_at = starts_at - interval '3 days'`); // so yesterday's orders count
  const ctx = { admin, shop, dal, customer, base: `/merchant/stores/${shop.store.id}/payouts`, adminBase: `/admin/payouts/shops/${shop.store.id}` };
  if (account) await approvedAccount(ctx);
  return ctx;
}
async function approvedAccount(ctx, body = BANK) {
  const { pendingAccount } = expectStatus(await call('put', `${ctx.base}/account`, ctx.shop.merchant, body), 200);
  return expectStatus(await call('post', `/admin/payouts/accounts/${pendingAccount.id}/approve`, ctx.admin.auth, {}), 200);
}
/** An order completed yesterday, so due since last midnight; `today` leaves it waiting for the next one. */
async function sold(ctx, { quantity = 1, order: extra = {}, complete = true, today = false } = {}) {
  await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.dal.product.id, ctx.dal.variant.id, quantity);
  const { order } = expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, paymentMethod: 'online', ...extra }), 201);
  if (order.paymentMethod !== 'cash') await flow.payOnline(ctx.customer, order.id);
  if (complete) await flow.fulfil(ctx.shop, order.id, extra.fulfilmentMode ?? 'pickup');
  if (complete && !today) await sql(`update orders set completed_at = completed_at - interval '1 day' where id = $1`, [order.id]);
  return order;
}
const summary = async (ctx) => expectStatus(await call('get', `${ctx.base}/summary`, ctx.shop.merchant), 200);
const shopView = async (ctx) => expectStatus(await call('get', ctx.adminBase, ctx.admin.auth), 200);
const lines = async (ctx) => expectStatus(await call('get', `${ctx.base}/statement`, ctx.shop.merchant), 200).lines;
const payouts = () => sql('select * from merchant_payouts order by created_at');
const kinds = (rows) => Object.fromEntries(rows.map((row) => [row.kind, row.amountPaise]));
/** The balance is the sum of its lines, whatever happened. */
async function expectAddsUp() {
  const rows = await sql(`select b.balance_paise::int as balance, coalesce((select sum(amount_paise) from merchant_payable_entries e where e.store_id = b.store_id and e.live = b.live), 0)::int as total from merchant_payable_balances b`);
  for (const row of rows) expect(row.balance).toBe(row.total);
}
const countOnly = async () => ({ data: (await sql('select accrue_merchant_payables(100) as counted'))[0].counted });
const payNow = (ctx, amountPaise) => call('post', `${ctx.adminBase}/pay`, ctx.admin.auth, { amountPaise });

describe('what a shop is owed', () => {
  it('counts a finished online order once, and nothing else', async () => {
    const ctx = await setup({ account: false });
    await sold(ctx);
    await sold(ctx, { complete: false });
    await sold(ctx, { order: { paymentMethod: 'cash' } });
    expect((await runMerchantPayouts()).counted).toBe(1);
    expect((await runMerchantPayouts()).counted).toBe(0);
    expect((await summary(ctx)).balance).toEqual({ owedPaise: 20000, availablePaise: 20000, heldPaise: 0, onTheWayPaise: 0 });
    expect(await lines(ctx)).toHaveLength(1);
    await expectAddsUp();
  });

  it('ignores orders finished before payouts were switched on, and keeps counting while they are off', async () => {
    const ctx = await setup({ rules: { isEnabled: false } });
    await sold(ctx);
    await runMerchantPayouts();
    expect((await summary(ctx)).balance.owedPaise).toBe(0);
    expectStatus(await call('put', '/admin/payouts/settings', ctx.admin.auth, RULES), 200);
    await sold(ctx, { today: true });
    expectStatus(await call('put', '/admin/payouts/settings', ctx.admin.auth, { ...RULES, isEnabled: false }), 200);
    expect(await runMerchantPayouts()).toMatchObject({ started: 0 });
    expect((await summary(ctx)).balance.owedPaise).toBe(20000);
    expect((await payNow(ctx, 20000)).status).toBe(409);
  });

  it('takes commission on the goods and gives the shop its own delivery fee', async () => {
    const ctx = await setup({ account: false, rules: { commissionBps: 250 } });
    const address = await flow.addAddress(ctx.customer);
    await sold(ctx, { order: { fulfilmentMode: 'delivery', addressId: address.id } });
    await runMerchantPayouts();
    expect(kinds(await lines(ctx))).toEqual({ order_sale: 20000, delivery_fee: 3000, commission: -500 });
    expectStatus(await call('put', `${ctx.adminBase}/terms`, ctx.admin.auth, { commissionBps: 1000, isPaused: false, reason: 'Agreed by phone' }), 200);
    await sold(ctx);
    await runMerchantPayouts();
    expect((await summary(ctx)).balance.owedPaise).toBe(22500 + 18000);
    await expectAddsUp();
  });

  it('CPSE keeps the fee when CPSE delivered', async () => {
    const ctx = await setup({ account: false });
    const address = await flow.addAddress(ctx.customer);
    const order = await sold(ctx, { order: { fulfilmentMode: 'delivery', addressId: address.id }, complete: false });
    await flow.fulfil(ctx.shop, order.id, 'delivery');
    await sql(`insert into delivery_providers (code, name) values ('own_fleet', 'CPSE riders') on conflict do nothing`);
    await sql(`insert into delivery_requests (order_id, store_id, status, provider, pickup_lat, pickup_lng, distance_km, customer_fee_paise, pickup_otp, drop_otp, delivered_at) values ($1, $2, 'delivered', 'own_fleet', 30.9, 75.8, 2, 3000, '1111', '2222', now())`, [order.id, ctx.shop.store.id]);
    await runMerchantPayouts();
    expect(kinds(await lines(ctx))).toEqual({ order_sale: 20000 });
  });

  it('makes up CPSE’s own coupon, not the shop’s', async () => {
    const ctx = await setup({ account: false, rules: { commissionBps: 1000 } });
    expectStatus(await call('post', '/admin/coupons', ctx.admin.auth, { code: 'CPSE50', title: '₹50 off', discountType: 'flat', amountOffPaise: 5000, minOrderPaise: 0 }), 201);
    await sold(ctx, { order: { couponCode: 'CPSE50' } });
    await runMerchantPayouts();
    expect(kinds(await lines(ctx))).toEqual({ order_sale: 15000, platform_discount: 5000, commission: -2000 });
  });

  it('holds an order whose money was given back, and says so', async () => {
    const ctx = await setup({ account: false });
    const order = await sold(ctx);
    await sql(`update payments set amount_paise = 100 where order_id = $1`, [order.id]);
    await expect(runMerchantPayouts()).rejects.toThrow(/could not be counted/);
    expect(await lines(ctx)).toEqual([]);
    // It does not stand in front of others, and stays an alert until someone settles it.
    await sold(ctx);
    await expect(runMerchantPayouts()).rejects.toThrow(/could not be counted/);
    expect(await lines(ctx)).toHaveLength(1);
    const { holds } = expectStatus(await call('get', '/admin/payouts/holds', ctx.admin.auth), 200);
    expect(holds).toMatchObject([{ order: { id: order.id }, tries: 1, why: expect.stringMatching(/Less money/) }]);
    expectStatus(await call('post', `/admin/payouts/holds/${order.id}/settle`, ctx.admin.auth, { note: 'Refunded by hand' }), 200);
    expect((await call('post', `/admin/payouts/holds/${order.id}/settle`, ctx.admin.auth, { note: 'Refunded by hand' })).status).toBe(404);
    await sql(`update payments set amount_paise = 20000 where order_id = $1`, [order.id]);
    expect(await runMerchantPayouts()).toMatchObject({ counted: 0 });
  });

  it('a held order keeps the commission it was held under', async () => {
    const ctx = await setup({ account: false });
    const order = await sold(ctx);
    await sql(`update payments set amount_paise = 100 where order_id = $1`, [order.id]);
    await runMerchantPayouts().catch(() => {});
    expectStatus(await call('put', '/admin/payouts/settings', ctx.admin.auth, { ...RULES, commissionBps: 1000 }), 200);
    await sql(`update payments set amount_paise = 20000 where order_id = $1`, [order.id]);
    await sql(`update merchant_payable_holds set last_tried_at = now() - interval '7 hours'`);
    await runMerchantPayouts();
    expect((await summary(ctx)).balance.owedPaise).toBe(20000);
  });

  it('real and test payments go to different balances, and an unmarked Razorpay payment to neither', async () => {
    const ctx = await setup({ account: false });
    const mark = (order, raw) => sql(`update payments set provider = 'razorpay', raw_payload = $2::jsonb where order_id = $1`, [order.id, JSON.stringify(raw)]);
    await mark(await sold(ctx), { live: true });
    await mark(await sold(ctx, { quantity: 2 }), { live: false });
    await mark(await sold(ctx), { status: 'captured' });
    await expect(runMerchantPayouts()).rejects.toThrow(/1 finished order/);
    const rows = await sql('select live, balance_paise::int as paise from merchant_payable_balances order by live');
    expect(rows).toEqual([{ live: false, paise: 40000 }, { live: true, paise: 20000 }]);
    // The mock sees, and pays, only the test side.
    expect((await summary(ctx)).balance.owedPaise).toBe(40000);
  });
});

describe('working out harder orders', () => {
  it('asks Razorpay whether an unmarked payment was real, before counting it', async () => {
    const ctx = await setup({ account: false });
    const order = await sold(ctx);
    await sql(`update payments set provider = 'razorpay', provider_ref = 'order_1', raw_payload = '{"paymentId":"pay_1"}' where order_id = $1`, [order.id]);
    Object.assign(env, { RAZORPAY_KEY_ID: 'rzp_live_abc', RAZORPAY_KEY_SECRET: 'secret-123' });
    // A test payment is not known to the live key.
    await expect(runMerchantPayouts()).rejects.toThrow(/could not be counted/);
    expect(await sql('select live from merchant_payable_entries')).toEqual([]);
    x.payments.pay_1 = { id: 'pay_1', order_id: 'order_1' };
    expect(await runMerchantPayouts()).toMatchObject({ counted: 1 });
    expect(await sql('select live, amount_paise from merchant_payable_entries')).toEqual([{ live: true, amount_paise: 20000 }]);
  });

  it('an order held until Razorpay answers keeps the commission, tax and wait it was completed under', async () => {
    const ctx = await setup({ account: false });
    const order = await sold(ctx);
    await sql(`update payments set provider = 'razorpay', provider_ref = 'order_1', raw_payload = '{"paymentId":"pay_1"}' where order_id = $1`, [order.id]);
    Object.assign(env, { RAZORPAY_KEY_ID: 'rzp_live_abc', RAZORPAY_KEY_SECRET: 'secret-123' });
    expectStatus(await call('put', '/admin/payouts/settings', ctx.admin.auth, { ...RULES, commissionBps: 500, commissionTaxBps: 1800, holdDays: 5 }), 200);
    x.payments.pay_1 = { id: 'pay_1', order_id: 'order_1' };
    await sql(`update merchant_payable_holds set last_tried_at = now() - interval '7 hours'`);
    expect(await runMerchantPayouts()).toMatchObject({ counted: 1 });
    expect(await sql('select kind, amount_paise, available_at <= now() as due from merchant_payable_entries')).toEqual([{ kind: 'order_sale', amount_paise: 20000, due: true }]);
    expect(await sql('select order_id from merchant_payable_holds')).toEqual([]);
  });

  it('pays what was kept when a substitute put a little more tax on a discounted order', async () => {
    const ctx = await setup({ account: false });
    expectStatus(await call('post', '/admin/coupons', ctx.admin.auth, { code: 'CPSE50', title: '₹50 off', discountType: 'flat', amountOffPaise: 5000, minOrderPaise: 0 }), 201);
    const order = await sold(ctx, { order: { couponCode: 'CPSE50' } });
    await sql(`update payments set amount_paise = 14100 where order_id = $1`, [order.id]);
    await runMerchantPayouts();
    expect(kinds(await lines(ctx))).toEqual({ order_sale: 14100, platform_discount: 5000 });
  });

  it('makes up the coins CPSE funded', async () => {
    const ctx = await setup({ account: false });
    expectStatus(await call('put', '/admin/rewards/settings', ctx.admin.auth, { redemptionEnabled: true, coinValuePaise: 20, maxRedeemPercent: 50, minRedeemCoins: 10 }), 200);
    expectStatus(await call('post', `/admin/rewards/wallets/${ctx.customer.id}/adjust`, ctx.admin.auth, { coins: 200, reason: 'Starting coins' }), 200);
    await sold(ctx, { order: { redeemCoins: 100 } });
    await runMerchantPayouts();
    expect(kinds(await lines(ctx))).toEqual({ order_sale: 18000, platform_discount: 2000 });
  });

  it('one payment for two shops is shared as each shop’s own order', async () => {
    useRazorpayX();
    const ctx = await setup({ account: false });
    const other = await flow.openShop({ name: 'Gupta Dairy' });
    await flow.publish(other);
    const milk = await flow.addSimpleProduct(other, { name: 'Milk', pricePaise: 6000, stock: 50 });
    await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.dal.product.id, ctx.dal.variant.id, 1);
    await flow.addToCart(ctx.customer, other.store.id, milk.product.id, milk.variant.id, 1);
    const shops = [ctx.shop, other].map((s) => ({ storeId: s.store.id, fulfilmentMode: 'pickup' }));
    const { quote } = expectStatus(await call('post', '/checkout/group/quote', ctx.customer.auth, { shops }), 200);
    expectStatus(await call('post', '/orders/group', ctx.customer.auth, { shops: shops.map((s, i) => ({ ...s, expectedTotalPaise: quote.shops[i].totals.totalPaise })), paymentMethod: 'online', expectedTotalPaise: quote.totals.totalPaise }, { 'Idempotency-Key': 'two-shops-1' }), 201);
    const orders = await sql('select id, store_id from orders');
    await flow.payOnline(ctx.customer, orders[0].id);
    // Paid through Razorpay with a live key: only the parent payment says so.
    await sql(`update payments set provider = 'razorpay'`);
    await sql(`update payments set raw_payload = '{"live":true}' where parent_payment_id is null and id in (select parent_payment_id from payments)`);
    for (const o of orders) await flow.fulfil(o.store_id === other.store.id ? other : ctx.shop, o.id);
    await runMerchantPayouts();
    expect(await sql('select live, balance_paise from merchant_payable_balances order by balance_paise')).toEqual([{ live: true, balance_paise: 6000 }, { live: true, balance_paise: 20000 }]);
  });

  it('takes tax on the commission as its own line, rounded to the paisa', async () => {
    const ctx = await setup({ account: false, rules: { commissionBps: 333, commissionTaxBps: 1800 } });
    await sold(ctx);
    await runMerchantPayouts();
    expect(kinds(await lines(ctx))).toEqual({ order_sale: 20000, commission: -666, commission_tax: -120 }); // 119.88
    expect((await summary(ctx)).balance.owedPaise).toBe(20000 - 666 - 120);
    expect(expectStatus(await call('get', '/admin/payouts/overview', ctx.admin.auth), 200).totals).toMatchObject({ commission30DaysPaise: 666, commissionTax30DaysPaise: 120 });
    await expectAddsUp();
  });

  it('is due at the first midnight in India after the order', async () => {
    const ctx = await setup({ account: false });
    // 23:59 and 00:01 in India: two minutes, and one night, apart. In the future, so nothing counts as late.
    for (const [completed, due] of [['2035-01-10T18:29:00Z', '2035-01-10T18:30:00.000Z'], ['2035-01-10T18:31:00Z', '2035-01-11T18:30:00.000Z']]) {
      const order = await sold(ctx, { today: true });
      await sql('update orders set completed_at = $2 where id = $1', [order.id, completed]);
      await runMerchantPayouts();
      const [line] = await sql('select available_at from merchant_payable_entries where order_id = $1', [order.id]);
      expect(new Date(line.available_at).toISOString()).toBe(due);
    }
  });

  it('an order keeps the commission it was completed under', async () => {
    const ctx = await setup({ account: false });
    await sold(ctx);
    expectStatus(await call('put', '/admin/payouts/settings', ctx.admin.auth, { ...RULES, commissionBps: 1000 }), 200);
    await runMerchantPayouts();
    expect((await summary(ctx)).balance.owedPaise).toBe(20000);
  });

  it('a shop that delivered after CPSE could not gets the fee', async () => {
    const ctx = await setup({ account: false });
    const address = await flow.addAddress(ctx.customer);
    const order = await sold(ctx, { order: { fulfilmentMode: 'delivery', addressId: address.id } });
    await sql(`insert into delivery_providers (code, name) values ('own_fleet', 'CPSE riders') on conflict do nothing`);
    await sql(`insert into delivery_requests (order_id, store_id, status, provider, pickup_lat, pickup_lng, distance_km, customer_fee_paise, pickup_otp, drop_otp, failed_at, failure_reason) values ($1, $2, 'failed', 'own_fleet', 30.9, 75.8, 2, 3000, '1111', '2222', now(), 'No rider')`, [order.id, ctx.shop.store.id]);
    await runMerchantPayouts();
    expect(kinds(await lines(ctx))).toEqual({ order_sale: 20000, delivery_fee: 3000 });
  });
});

describe('the payout account', () => {
  it('is approved by an admin before use; the number is never kept or returned', async () => {
    useRazorpayX();
    const ctx = await setup({ account: false });
    await sold(ctx);
    const saved = await call('put', `${ctx.base}/account`, ctx.shop.merchant, BANK);
    expect(expectStatus(saved, 200).pendingAccount).toMatchObject({ masked: 'XXXX6789', ifsc: 'HDFC0000053', status: 'pending' });
    expect(x.accounts[0].bank_account).toEqual({ name: 'Ramesh Sharma', ifsc: 'HDFC0000053', account_number: NUMBER });
    expect(JSON.stringify([saved.body, await sql('select * from merchant_payout_accounts'), await sql('select * from admin_actions'), await sql('select * from merchant_notifications')])).not.toContain(NUMBER);
    await runMerchantPayouts();
    expect(await payouts()).toEqual([]);

    const seen = await shopView(ctx);
    expect(seen.verifiedNames.ownerName).toBe('Ramesh Sharma');
    expectStatus(await call('post', `/admin/payouts/accounts/${seen.pendingAccount.id}/approve`, ctx.admin.auth, {}), 200);
    expect((await call('post', `/admin/payouts/accounts/${seen.pendingAccount.id}/approve`, ctx.admin.auth, {})).status).toBe(409);
    await runMerchantPayouts();
    expect(await payouts()).toHaveLength(1);
  });

  it('a new one leaves the approved one in use; a refused one says why', async () => {
    const ctx = await setup();
    const after = expectStatus(await call('put', `${ctx.base}/account`, ctx.shop.merchant, { kind: 'upi', holderName: 'Ramesh Sharma', vpa: 'ramesh@okaxis' }), 200);
    expect(after).toMatchObject({ account: { masked: 'XXXX6789' }, pendingAccount: { masked: 'ra***@okaxis' } });
    expectStatus(await call('post', `/admin/payouts/accounts/${after.pendingAccount.id}/reject`, ctx.admin.auth, { reason: 'Name does not match' }), 200);
    expect(await summary(ctx)).toMatchObject({ account: { masked: 'XXXX6789' }, pendingAccount: null, rejectedAccount: { rejectReason: 'Name does not match' } });
  });

  it('the partner refusing or not answering saves nothing', async () => {
    useRazorpayX();
    const ctx = await setup({ account: false });
    x.refuse = `Invalid account ${NUMBER}`;
    const refused = await call('put', `${ctx.base}/account`, ctx.shop.merchant, BANK);
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).not.toContain(NUMBER);
    x.refuse = null;
    x.down = true;
    expect((await call('put', `${ctx.base}/account`, ctx.shop.merchant, BANK)).status).toBe(503);
    expect(await sql('select id from merchant_payout_accounts')).toEqual([]);
  });

  it('belongs to its shop, and payouts to the right admins', async () => {
    const ctx = await setup();
    const other = await flow.openShop({ name: 'Other' });
    for (const path of ['summary', 'statement']) expect((await call('get', `${ctx.base}/${path}`, other.merchant)).status).toBe(404);
    expect((await call('put', `${ctx.base}/account`, other.merchant, BANK)).status).toBe(404);
    expect((await call('get', '/admin/payouts/overview', ctx.shop.merchant)).status).toBe(403);
    await sql(`update platform_admins set role = 'support' where id = $1`, [ctx.admin.id]);
    expect((await call('get', '/admin/payouts/overview', ctx.admin.auth)).status).toBe(403);
  });
});

describe('paying', () => {
  it('waits for last night’s orders to be counted, so none is left for the next night', async () => {
    const ctx = await setup();
    await sold(ctx);
    const { data } = await countOnly();
    expect(data.accrued).toBe(1);
    await sold(ctx, { quantity: 2 }); // finished before midnight, not counted yet
    const start = async () => (await sql(`select create_merchant_payout($1, false, 'mock') as made`, [ctx.shop.store.id]))[0].made;
    expect(await start()).toEqual({ result: 'not_counted_yet' });
    await countOnly();
    expect(await start()).toMatchObject({ result: 'created', amount_paise: 60000 });
  });

  it('leaves today’s orders for the coming midnight', async () => {
    const ctx = await setup();
    await sold(ctx, { today: true });
    await runMerchantPayouts();
    expect(await payouts()).toEqual([]);
    expect((await summary(ctx)).balance).toMatchObject({ availablePaise: 0, heldPaise: 20000 });
    const [{ hour, soon }] = await sql(`select to_char(available_at at time zone 'Asia/Kolkata', 'HH24:MI:SS') as hour, available_at between now() and now() + interval '1 day' as soon from merchant_payable_entries`);
    expect({ hour, soon }).toEqual({ hour: '00:00:00', soon: true });
  });

  it('waits out the hold and the minimum, then pays once a day', async () => {
    const ctx = await setup({ rules: { holdDays: 2, minPayoutPaise: 30000 } });
    await sold(ctx);
    await runMerchantPayouts();
    expect((await summary(ctx)).balance).toMatchObject({ availablePaise: 0, heldPaise: 20000 });
    expectStatus(await call('put', '/admin/payouts/settings', ctx.admin.auth, { ...RULES, minPayoutPaise: 30000 }), 200);
    await sold(ctx);
    await runMerchantPayouts();
    expect(await payouts()).toEqual([]); // 200 free, 300 needed
    await sold(ctx);
    await runMerchantPayouts();
    expect(await payouts()).toMatchObject([{ status: 'processing', live: false }]);
    expect((await summary(ctx)).balance).toEqual({ owedPaise: 20000, availablePaise: 0, heldPaise: 20000, onTheWayPaise: 40000 });
    await runMerchantPayouts();
    expect(await payouts()).toMatchObject([{ status: 'paid' }]);
    await sold(ctx, { quantity: 3 });
    await runMerchantPayouts();
    expect(await payouts()).toHaveLength(1);
    await expectAddsUp();
  });

  it('sends what RazorpayX needs, and the webhook finishes it', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    await runMerchantPayouts();
    const [row] = await payouts();
    expect(x.payouts).toMatchObject([{ key: row.id, reference_id: row.id, account_number: ACCOUNT, amount: 20000, currency: 'INR', mode: 'IMPS', purpose: 'payout', queue_if_low_balance: true }]);
    Object.assign(x.payouts[0], { status: 'processed', utr: 'HDFC123' });
    expect(expectStatus(await hook(x.payouts[0], 'payout.processed', { eventId: 'e1' }), 200)).toEqual({ applied: true });
    expect(expectStatus(await hook(x.payouts[0], 'payout.processed', { eventId: 'e1' }), 200)).toMatchObject({ reason: 'DUPLICATE_EVENT' });
    expect(await payouts()).toMatchObject([{ status: 'paid', utr: 'HDFC123' }]);
    const { payouts: seen } = expectStatus(await call('get', ctx.base, ctx.shop.merchant), 200);
    expect(seen).toMatchObject([{ status: 'paid', bankReference: 'HDFC123', account: { masked: 'XXXX6789' } }]);
    expect(seen[0]).not.toHaveProperty('partnerReference');
    expect((await sql(`select title from merchant_notifications where type = 'payout_update' and title like '%sent to your account'`))).toHaveLength(1);
  });

  it('a lost answer is looked up, never paid again', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    x.loseAnswer = /POST \/payouts/;
    await expect(runMerchantPayouts()).rejects.toThrow(/could not be moved on/);
    expect(await payouts()).toMatchObject([{ status: 'queued', attempts: 1 }]);
    expect((await payNow(ctx, 20000)).status).toBe(409);
    await runMerchantPayouts();
    expect(x.payouts).toHaveLength(1);
    expect(await payouts()).toMatchObject([{ status: 'processing', provider_payout_ref: x.payouts[0].id }]);
    expect((await summary(ctx)).balance.owedPaise).toBe(0);
  });

  it('our own account being refused fails no shop’s payout', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    Object.assign(x, { refuse: 'The account number is invalid.', refuseField: 'account_number' });
    await expect(runMerchantPayouts()).rejects.toThrow();
    expect(await payouts()).toMatchObject([{ status: 'queued' }]);
  });

  it('a failed payout goes back to the balance once, and waits for a person', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    await runMerchantPayouts();
    Object.assign(x.payouts[0], { status: 'failed', status_details: { description: 'Beneficiary bank is down' } });
    expectStatus(await hook(x.payouts[0], 'payout.failed'), 200);
    expectStatus(await hook(x.payouts[0], 'payout.failed'), 200);
    await runMerchantPayouts();
    expect(await payouts()).toMatchObject([{ status: 'failed', failure_reason: 'Beneficiary bank is down' }]);
    expect((await summary(ctx)).balance.availablePaise).toBe(20000);
    expect(expectStatus(await call('get', '/admin/payouts/overview', ctx.admin.auth), 200).totals.needsAttention).toBe(1);
    expect(expectStatus(await call('get', '/admin/payouts/shops?filter=attention', ctx.admin.auth), 200).shops).toMatchObject([{ needsAttention: true, availablePaise: 20000 }]);

    expect((await payNow(ctx, 19999)).body.error.code).toBe('AMOUNT_CHANGED');
    const again = expectStatus(await payNow(ctx, 20000), 201);
    expect(again.payouts).toMatchObject([{ status: 'processing', source: 'admin' }, { status: 'failed' }]);
    expect((await payNow(ctx, 20000)).status).toBe(409);
    expect(x.payouts).toHaveLength(2);
    await expectAddsUp();
  });

  it('money the bank sends back later is owed again; a late "paid" is flagged, not believed', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    await runMerchantPayouts();
    x.payouts[0].status = 'processed';
    await runMerchantPayouts();
    x.payouts[0].status = 'reversed';
    expectStatus(await hook(x.payouts[0], 'payout.reversed'), 200);
    expect(await payouts()).toMatchObject([{ status: 'reversed' }]);
    expect((await summary(ctx)).balance.owedPaise).toBe(20000);
    x.payouts[0].status = 'processed';
    expect(expectStatus(await hook(x.payouts[0], 'payout.updated'), 200)).toMatchObject({ applied: false, reason: 'CONFLICT' });
    const [row] = await payouts();
    expect(row.review_note).toMatch(/Check with them/);
    // Paying again now could pay twice.
    expect((await payNow(ctx, 20000)).status).toBe(409);
    expectStatus(await call('post', `/admin/payouts/${row.id}/reviewed`, ctx.admin.auth, { wasPaid: false, note: 'Bank confirms it came back' }), 200);
    expectStatus(await payNow(ctx, 20000), 201);
    await expectAddsUp();
  });

  it('a retry is never called failed, even if our account changed in between', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    x.loseAnswer = /POST \/payouts/;
    await expect(runMerchantPayouts()).rejects.toThrow();
    env.RAZORPAYX_ACCOUNT_NUMBER = '1112220000000000';
    await runMerchantPayouts();
    expect(await payouts()).toMatchObject([{ status: 'processing', debit_ref: ACCOUNT }]);
    // And when even the look-up finds nothing, a refusal decides nothing.
    await sql(`update merchant_payouts set status = 'queued', provider_payout_ref = null`);
    x.payouts.length = 0;
    x.refuse = 'Different request body sent for the same Idempotency Key.';
    await expect(runMerchantPayouts()).rejects.toThrow();
    expect(await payouts()).toMatchObject([{ status: 'queued' }]);
    expect((await summary(ctx)).balance.owedPaise).toBe(0);
  });

  it('turned away before anything was sent, then refused for good: that one is failed', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    Object.assign(x, { refuse: 'The account number is invalid.', refuseField: 'account_number' });
    await expect(runMerchantPayouts()).rejects.toThrow();
    Object.assign(x, { refuse: 'Fund account is inactive', refuseField: 'fund_account_id' });
    await runMerchantPayouts();
    const [row] = await payouts();
    expect(row).toMatchObject({ status: 'failed', failure_reason: 'Fund account is inactive' });
    // A payout we were told was refused turns up on its way: stop and ask.
    x.payouts.push({ id: 'pout_ghost', reference_id: row.id, amount: 20000, status: 'processing' });
    expect(expectStatus(await hook(x.payouts[0], 'payout.initiated'), 200).reason).toBe('CONFLICT');
    expect((await payNow(ctx, 20000)).status).toBe(409);
  });

  it('a review that finds it was paid takes the money off again, and it can still come back', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    await runMerchantPayouts();
    x.payouts[0].status = 'failed';
    await runMerchantPayouts();
    x.payouts[0].status = 'processed';
    expectStatus(await hook(x.payouts[0], 'payout.processed'), 200);
    const [row] = await payouts();
    const reviewed = () => call('post', `/admin/payouts/${row.id}/reviewed`, ctx.admin.auth, { wasPaid: true, note: 'Bank says paid' });
    expect(expectStatus(await reviewed(), 200)).toMatchObject({ balance: { owedPaise: 0 }, payouts: [{ status: 'paid', reviewNote: null }] });
    expect((await reviewed()).status).toBe(404);
    x.payouts[0].status = 'reversed';
    expectStatus(await hook(x.payouts[0], 'payout.reversed'), 200);
    expect((await summary(ctx)).balance.owedPaise).toBe(20000);
    await expectAddsUp();
  });

  it('a wrong account number of ours is forgotten once corrected', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    env.RAZORPAYX_ACCOUNT_NUMBER = '1112220000000000';
    Object.assign(x, { refuse: 'The account number is invalid.', refuseField: 'account_number' });
    await expect(runMerchantPayouts()).rejects.toThrow();
    env.RAZORPAYX_ACCOUNT_NUMBER = ACCOUNT;
    x.refuse = null;
    await runMerchantPayouts();
    expect(x.payouts).toMatchObject([{ account_number: ACCOUNT }]);
    expect(await payouts()).toMatchObject([{ status: 'processing' }]);
  });

  it('one that may never have arrived ends when a person says so, with the money owed again', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    x.down = true;
    await expect(runMerchantPayouts()).rejects.toThrow();
    Object.assign(x, { down: false, refuse: 'Fund account is inactive' });
    for (let i = 0; i < 4; i += 1) await runMerchantPayouts().catch(() => {});
    const [row] = await payouts();
    expect(row).toMatchObject({ status: 'queued', attempts: 4, review_note: expect.stringMatching(/Ask them/) });
    expect((await payNow(ctx, 20000)).status).toBe(409);
    const after = expectStatus(await call('post', `/admin/payouts/${row.id}/reviewed`, ctx.admin.auth, { wasPaid: false, note: 'They never got it' }), 200);
    expect(after).toMatchObject({ balance: { owedPaise: 20000 }, payouts: [{ status: 'failed', reviewNote: null }] });
    await expectAddsUp();
  });

  it('payouts left from testing do not trouble the live server', async () => {
    useRazorpayX();
    const ctx = await setup();
    await sold(ctx);
    await runMerchantPayouts();
    useRazorpayX('live');
    expect(await runMerchantPayouts()).toMatchObject({ stuck: 0, checked: 0 });
    await sql(`update merchant_payout_settings set is_enabled = false`);
    expect((await summary(ctx)).testMode).toBe(false);
  });

  it('a paused shop is not paid; a correction below zero is worked off', async () => {
    const ctx = await setup();
    await sold(ctx);
    expectStatus(await call('put', `${ctx.adminBase}/terms`, ctx.admin.auth, { commissionBps: null, isPaused: true, reason: 'Checking a complaint' }), 200);
    await runMerchantPayouts();
    expect(await payouts()).toEqual([]);
    expect((await summary(ctx)).terms).toMatchObject({ isPaused: true, pauseReason: 'Checking a complaint' });
    const fix = { amountPaise: -25000, note: 'Goods returned', key: 'fix-00001' };
    expectStatus(await call('post', `${ctx.adminBase}/adjustments`, ctx.admin.auth, fix), 201);
    expectStatus(await call('post', `${ctx.adminBase}/adjustments`, ctx.admin.auth, fix), 201);
    expect((await call('post', `${ctx.adminBase}/adjustments`, ctx.admin.auth, { ...fix, amountPaise: -1 })).status).toBe(409);
    expect((await summary(ctx)).balance.owedPaise).toBe(-5000);
    expect(await sql(`select id from admin_actions where action = 'merchant_payable_adjusted'`)).toHaveLength(1);
    expectStatus(await call('put', `${ctx.adminBase}/terms`, ctx.admin.auth, { commissionBps: null, isPaused: false, reason: 'Settled' }), 200);
    await sold(ctx);
    await runMerchantPayouts();
    expect(await payouts()).toMatchObject([{ amount_paise: 15000 }]);
  });
});

describe('the records', () => {
  it('cannot be changed, and real ones keep their store', async () => {
    const ctx = await setup();
    await sold(ctx);
    await runMerchantPayouts();
    await expect(sql('update merchant_payable_entries set amount_paise = 1')).rejects.toThrow(/permanent/);
    await expect(sql('delete from merchant_payable_entries')).rejects.toThrow(/permanent/);
    await expect(sql('update merchant_payouts set amount_paise = 100')).rejects.toThrow(/permanent/);
    await sql(`select post_merchant_payable($1, true, 'adjustment', 500, 'real-money', null, null, null, 'Real money')`, [ctx.shop.store.id]);
    expect((await call('delete', `/merchant/stores/${ctx.shop.store.id}`, ctx.shop.merchant)).status).not.toBe(200);
    await expect(sql('select delete_store($1)', [ctx.shop.store.id])).rejects.toThrow(/PAYOUT_HISTORY/);
  });

  it('a finished real order that is not counted yet keeps its store too', async () => {
    const ctx = await setup({ account: false });
    const order = await sold(ctx);
    const mark = (raw) => sql(`update payments set provider = 'razorpay', raw_payload = $2::jsonb where order_id = $1`, [order.id, JSON.stringify(raw)]);
    for (const raw of [{ live: true }, {}]) {
      await mark(raw);
      await expect(sql('select delete_store($1)', [ctx.shop.store.id])).rejects.toThrow(/PAYOUT_HISTORY/);
    }
    await mark({ live: false });
    await sql('select delete_store($1)', [ctx.shop.store.id]);
  });

  it('test ones go with a deleted store', async () => {
    const ctx = await setup();
    await sold(ctx);
    await runMerchantPayouts();
    await sql('select delete_store($1)', [ctx.shop.store.id]);
    expect(await sql('select id from merchant_payouts')).toEqual([]);
  });
});

describe('setting up', () => {
  it('needs the account and the webhook secret before real transfers', () => {
    const base = { ...process.env, PAYOUT_PROVIDER: 'razorpayx', RAZORPAYX_KEY_ID: 'rzp_test_abc', RAZORPAYX_KEY_SECRET: 'secret-123' };
    expect(() => loadEnv(base)).toThrow(/RAZORPAYX_ACCOUNT_NUMBER/);
    expect(loadEnv({ ...base, RAZORPAYX_ACCOUNT_NUMBER: ACCOUNT, RAZORPAYX_WEBHOOK_SECRET: HOOK_SECRET }).PAYOUT_PROVIDER).toBe('razorpayx');
  });

  it('the webhook is closed without a secret and refuses a wrong signature', async () => {
    expect((await hook({}, 'payout.processed')).status).toBe(404);
    useRazorpayX();
    expect((await hook({}, 'payout.processed', { signature: 'ab'.repeat(32) })).status).toBe(401);
    expect(expectStatus(await hook({ id: 'pout_1', reference_id: 'someone-else' }, 'payout.processed'), 200)).toEqual({ applied: false, reason: 'UNKNOWN_REFERENCE' });
  });
});

let eventNo = 0;
function hook(payout, event, { eventId, signature } = {}) {
  eventNo += 1;
  const raw = JSON.stringify({ entity: 'event', event, payload: { payout: { entity: payout } } });
  return api().post(url('/payouts/webhook/razorpayx')).set('Content-Type', 'application/json')
    .set('X-Razorpay-Signature', signature ?? hmac(HOOK_SECRET, raw)).set('x-razorpay-event-id', eventId ?? `evt_${eventNo}`).send(raw);
}
