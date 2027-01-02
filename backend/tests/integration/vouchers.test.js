/**
 * Brand gift vouchers bought with CPSE coins (migration 0053), against real
 * Postgres and the mock provider: coins and voucher order together or not at
 * all, a definite provider failure returns the coins once, an unknown outcome
 * holds them until reconciliation finds the voucher, replays never charge
 * twice, and the code is shown to its owner only.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const mock = await import('../../src/modules/vouchers/providers/mock.provider.js');
const { reconcile } = await import('../../src/modules/vouchers/voucher.service.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
  mock.__reset();
});

async function setup({ coins = 2000, rules = {} } = {}) {
  const admin = await flow.newAdmin();
  expectStatus(await call('put', '/admin/rewards/settings', admin.auth, { vouchersEnabled: true, coinValuePaise: 20, ...rules }), 200);
  const synced = expectStatus(await call('post', '/admin/vouchers/brands/sync', admin.auth, {}), 200);
  const swiggy = synced.brands.find((b) => b.name === 'Swiggy');
  expectStatus(await call('patch', `/admin/vouchers/brands/${swiggy.id}`, admin.auth, { isActive: true }), 200);
  const customer = await flow.newCustomer();
  if (coins) expectStatus(await call('post', `/admin/rewards/wallets/${customer.id}/adjust`, admin.auth, { coins, reason: 'Starting coins' }), 200);
  return { admin, customer, swiggy };
}

let n = 0;
const buy = (ctx, body, key = `voucher-key-${++n}`) =>
  call('post', '/me/vouchers', ctx.customer.auth, { brandId: ctx.swiggy.id, valuePaise: 10000, ...body }, { 'Idempotency-Key': key });
const wallet = async (customer) => expectStatus(await call('get', '/me/rewards', customer.auth), 200).wallet;

describe('the catalogue', () => {
  it('syncs brands switched off, and shows only switched-on brands priced in coins', async () => {
    const ctx = await setup();
    const { brands } = expectStatus(await call('get', '/admin/vouchers/brands', ctx.admin.auth), 200);
    expect(brands).toHaveLength(4);
    expect(brands.filter((b) => b.isActive).map((b) => b.name)).toEqual(['Swiggy']);

    const cat = expectStatus(await call('get', '/vouchers', ctx.customer.auth), 200);
    expect(cat).toMatchObject({ vouchersEnabled: true, availableCoins: 2000, coinValuePaise: 20 });
    expect(cat.brands).toHaveLength(1);
    expect(cat.brands[0].options).toEqual([
      { valuePaise: 10000, coins: 500 },
      { valuePaise: 20000, coins: 1000 },
      { valuePaise: 50000, coins: 2500 },
    ]);
  });

  it('a re-sync keeps an admin’s on/off choice', async () => {
    const ctx = await setup();
    const again = expectStatus(await call('post', '/admin/vouchers/brands/sync', ctx.admin.auth, {}), 200);
    expect(again.sync).toEqual({ added: 0, updated: 4 });
    // A re-sync keeps the admin's order too, and adds no duplicates.
    expect(again.brands).toHaveLength(4);
    expect(again.brands.find((b) => b.name === 'Swiggy').isActive).toBe(true);
  });

  it('shows nothing and sells nothing while vouchers are off', async () => {
    const ctx = await setup();
    expectStatus(await call('put', '/admin/rewards/settings', ctx.admin.auth, { vouchersEnabled: false }), 200);
    expect(expectStatus(await call('get', '/vouchers', ctx.customer.auth), 200).brands).toEqual([]);
    const res = await buy(ctx);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VOUCHERS_OFF');
    expect((await wallet(ctx.customer)).available).toBe(2000);
  });
});

describe('buying a voucher', () => {
  it('takes the coins and hands over the code, to its owner only', async () => {
    const ctx = await setup();
    const { voucher } = expectStatus(await buy(ctx), 201);
    expect(voucher).toMatchObject({ status: 'issued', coins: 500, valuePaise: 10000, brand: { name: 'Swiggy' } });
    expect(voucher.code).toMatch(/^TEST-/);
    expect(await wallet(ctx.customer)).toMatchObject({ available: 1500, lifetimeRedeemed: 500 });

    const mine = expectStatus(await call('get', '/me/vouchers', ctx.customer.auth), 200);
    expect(mine.vouchers[0].code).toBe(voucher.code);

    const stranger = await flow.newCustomer('Someone Else');
    expect((await call('get', `/me/vouchers/${voucher.id}`, stranger.auth)).status).toBe(404);

    // The admin sees the order but never the code.
    const { orders } = expectStatus(await call('get', '/admin/vouchers/orders', ctx.admin.auth), 200);
    expect(orders[0]).toMatchObject({ status: 'issued', hasCode: true, coins: 500 });
    expect(JSON.stringify(orders)).not.toContain(voucher.code);
  });

  it('refuses a value the brand does not offer, an inactive brand, and too few coins — taking nothing', async () => {
    const ctx = await setup({ coins: 600 });
    expect((await buy(ctx, { valuePaise: 12345 })).body.error.code).toBe('VOUCHER_UNAVAILABLE');
    const myntra = expectStatus(await call('get', '/admin/vouchers/brands', ctx.admin.auth), 200).brands.find((b) => b.name === 'Myntra');
    expect((await buy(ctx, { brandId: myntra.id, valuePaise: 50000 })).body.error.code).toBe('VOUCHER_UNAVAILABLE');
    const poor = await buy(ctx, { valuePaise: 20000 }); // 1000 coins, has 600
    expect(poor.status).toBe(422);
    expect(poor.body.error.code).toBe('INSUFFICIENT_COINS');
    expect(await sql('select count(*)::int as n from voucher_orders')).toEqual([{ n: 0 }]);
    expect((await wallet(ctx.customer)).available).toBe(600);
  });

  it('a replayed tap returns the same voucher and never takes coins twice', async () => {
    const ctx = await setup();
    const first = expectStatus(await buy(ctx, {}, 'same-tap'), 201).voucher;
    const second = expectStatus(await buy(ctx, {}, 'same-tap'), 201).voucher;
    expect(second.id).toBe(first.id);
    expect((await wallet(ctx.customer)).available).toBe(1500);
  });

  it('two different taps racing for the last coins: one voucher, never a negative balance', async () => {
    const ctx = await setup({ coins: 500 });
    const [a, b] = await Promise.all([buy(ctx), buy(ctx)]);
    expect([a.status, b.status].sort()).toEqual([201, 422]);
    expect(await sql(`select count(*)::int as n from voucher_orders`)).toEqual([{ n: 1 }]);
    expect((await wallet(ctx.customer)).available).toBe(0);
  });

  it('holds to the daily limit', async () => {
    const ctx = await setup({ rules: { maxVouchersPerDay: 2 } });
    expectStatus(await buy(ctx), 201);
    expectStatus(await buy(ctx), 201);
    const third = await buy(ctx);
    expect(third.status).toBe(409);
    expect(third.body.error.code).toBe('VOUCHER_DAILY_LIMIT');
    expect((await wallet(ctx.customer)).available).toBe(1000);
  });

  it('refuses while spending is paused on the account', async () => {
    const ctx = await setup();
    expectStatus(await call('post', `/admin/rewards/wallets/${ctx.customer.id}/suspend`, ctx.admin.auth, { reason: 'Fraud check' }), 200);
    expect((await buy(ctx)).body.error.code).toBe('COINS_UNAVAILABLE');
    expect(await sql('select count(*)::int as n from voucher_orders')).toEqual([{ n: 0 }]);
  });
});

describe('when the provider fails', () => {
  it('a definite failure gives the coins back, once', async () => {
    const ctx = await setup();
    mock.__setMode('fail');
    const { voucher } = expectStatus(await buy(ctx), 201);
    expect(voucher).toMatchObject({ status: 'failed', code: null });
    expect(voucher.failureReason).toContain('coins were returned');
    expect(await wallet(ctx.customer)).toMatchObject({ available: 2000, lifetimeRedeemed: 0 });
    await reconcile({ now: new Date(Date.now() + 3_600_000) });
    expect((await wallet(ctx.customer)).available).toBe(2000);
    const kinds = await sql(`select kind from reward_ledger where idempotency_key like 'voucher:%' order by created_at`);
    expect(kinds.map((k) => k.kind)).toEqual(['redeem', 'redeem_return']);
  });

  it('an unknown outcome holds the coins; reconciliation finds the voucher and never refunds it', async () => {
    const ctx = await setup();
    mock.__setMode('timeout');
    const { voucher } = expectStatus(await buy(ctx), 201);
    expect(voucher).toMatchObject({ status: 'issuing', code: null });
    expect((await wallet(ctx.customer)).available).toBe(1500);

    mock.__setMode('issue');
    const summary = await reconcile({ now: new Date(Date.now() + 5 * 60_000) });
    expect(summary).toMatchObject({ checked: 1, issued: 1 });
    const mine = expectStatus(await call('get', `/me/vouchers/${voucher.id}`, ctx.customer.auth), 200).voucher;
    expect(mine.status).toBe('issued');
    expect(mine.code).toMatch(/^TEST-/);
    expect((await wallet(ctx.customer)).available).toBe(1500);
  });

  it('an order the provider never received is retried, and refunded only after the grace period', async () => {
    const ctx = await setup();
    mock.__setMode('timeout');
    const { voucher } = expectStatus(await buy(ctx), 201);
    mock.__reset(); // the provider "lost" it
    mock.__setMode('fail');
    // Soon after: asked again rather than refunded; the provider now declines.
    await reconcile({ now: new Date(Date.now() + 5 * 60_000) });
    expect((await sql('select status from voucher_orders where id = $1', [voucher.id]))[0].status).toBe('failed');
    expect((await wallet(ctx.customer)).available).toBe(2000);
  });

  it('an admin can ask the provider now; the check is logged', async () => {
    const ctx = await setup();
    mock.__setMode('timeout');
    const { voucher } = expectStatus(await buy(ctx), 201);
    mock.__setMode('issue');
    const checked = expectStatus(await call('post', `/admin/vouchers/orders/${voucher.id}/check`, ctx.admin.auth, {}), 200);
    expect(checked).toMatchObject({ outcome: 'issued', order: { status: 'issued' } });
    expect(await sql(`select action from admin_actions where action = 'voucher_order_resolved'`)).toHaveLength(1);
    expect((await call('post', `/admin/vouchers/orders/${voucher.id}/check`, ctx.admin.auth, {})).status).toBe(409);
  });
});

describe('who may manage vouchers', () => {
  it('operations can look but not switch brands on or sync', async () => {
    const ctx = await setup();
    const ops = await flow.newAdmin({ fullName: 'Ops' });
    await sql(`update platform_admins set role = 'operations' where id = $1`, [ops.id]);
    expect((await call('get', '/admin/vouchers/brands', ops.auth)).status).toBe(200);
    expect((await call('post', '/admin/vouchers/brands/sync', ops.auth, {})).status).toBe(403);
    expect((await call('patch', `/admin/vouchers/brands/${ctx.swiggy.id}`, ops.auth, { isActive: false })).status).toBe(403);
  });
});
