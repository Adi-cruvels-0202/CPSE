/**
 * Platform rewards — CPSE coins (migration 0050), against real Postgres.
 * The spec's rewards tests that Phase 1 covers: correct coins for a completed
 * order, no duplicate coins, none for a cancelled order, reversal on refund,
 * expiry, plus first-order and milestone bonuses, the return window, rules,
 * admin adjustments (logged, idempotent, never below zero) and concurrency.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { call, expectStatus } = flow;
const rewards = await import('../../src/modules/rewards/rewards.service.js');

beforeEach(async () => {
  await resetDatabase();
});

async function turnOn(admin, overrides = {}) {
  return expectStatus(
    await call('put', '/admin/rewards/settings', admin.auth, { isActive: true, earnCoinsPer100: 2, coinValuePaise: 20, firstOrderBonus: 20, ...overrides }),
    200,
  ).settings;
}

/** A published shop with rice; a customer buys `kg` × 1 kg (₹120 each, 5% GST). */
async function setup() {
  const admin = await flow.newAdmin();
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 50 });
  const customer = await flow.newCustomer();
  return { admin, shop, rice, customer };
}

async function completedOrder({ shop, rice, customer }, kg = 5, { online = false } = {}) {
  await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, kg);
  const { order } = expectStatus(await flow.placeOrder(customer, { storeId: shop.store.id, ...(online ? { paymentMethod: 'online' } : {}) }), 201);
  if (online) await flow.payOnline(customer, order.id);
  await flow.fulfil(shop, order.id);
  return order;
}

const wallet = async (customer) => expectStatus(await call('get', '/me/rewards', customer.auth), 200).wallet;

describe('earning', () => {
  it('a completed order earns 2 coins per ₹100 of items, plus the first-order bonus; the customer sees how', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin);
    const order = await completedOrder(ctx, 5); // ₹600 of items → 12 coins

    const w = await wallet(ctx.customer);
    expect(w).toMatchObject({ available: 32, pending: 0, lifetimeEarned: 32, availableValuePaise: 32 * 20 });

    const { entries } = expectStatus(await call('get', '/me/rewards/ledger', ctx.customer.auth), 200);
    expect(entries.map((e) => [e.kind, e.coins, e.change])).toEqual(expect.arrayContaining([['earn', 12, 12], ['bonus', 20, 20]]));
    expect(entries.find((e) => e.kind === 'earn')).toMatchObject({ order: { orderNumber: order.orderNumber }, store: { name: 'Sharma Kirana' } });

    const mine = expectStatus(await call('get', `/orders/${order.id}`, ctx.customer.auth), 200).order;
    expect(mine.coins).toEqual({ earned: 32, reversed: 0 });

    const [note] = await sql(`select title from notifications where customer_id = $1 and payload->>'kind' = 'platform_coins'`, [ctx.customer.id]);
    expect(note.title).toBe('You earned 32 CPSE coins');
  });

  it('nothing while the programme is off, and nothing for a cancelled order', async () => {
    const ctx = await setup();
    await completedOrder(ctx, 2);
    expect((await wallet(ctx.customer)).available).toBe(0);

    await turnOn(ctx.admin);
    await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 3);
    const { order } = expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id }), 201);
    expectStatus(await call('post', `/orders/${order.id}/cancel`, ctx.customer.auth, {}), 200);
    expect(await sql('select count(*)::int as n from reward_ledger')).toEqual([{ n: 0 }]);
  });

  it('a replayed completion cannot credit twice', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin, { firstOrderBonus: 0 });
    const order = await completedOrder(ctx, 5);
    // The same earn, posted again with its key, is a no-op.
    await sql(`select public.post_reward_entry($1, 'earn', 12, 'replay', $2)`, [ctx.customer.id, `earn:${order.id}`]);
    expect((await wallet(ctx.customer)).available).toBe(12);
    expect(await sql(`select count(*)::int as n from reward_ledger where kind = 'earn'`)).toEqual([{ n: 1 }]);
  });

  it('first-order bonus once only; milestone bonus on the Nth completed order', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin, { earnCoinsPer100: 0, firstOrderBonus: 20, milestoneOrders: 3, milestoneBonus: 50 });
    for (let i = 0; i < 3; i += 1) await completedOrder(ctx, 1);
    const kinds = await sql(`select reason, coins from reward_ledger order by created_at`);
    expect(kinds).toEqual([
      { reason: 'First order bonus', coins: 20 },
      { reason: 'Bonus for 3 completed orders', coins: 50 },
    ]);
    expect((await wallet(ctx.customer)).available).toBe(70);
  });

  it('respects the minimum order, the per-order cap and excluded shop types', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin, { firstOrderBonus: 0, minOrderPaiseToEarn: 50000, maxCoinsPerOrder: 5 });
    await completedOrder(ctx, 2); // ₹240 < ₹500: nothing
    expect((await wallet(ctx.customer)).available).toBe(0);
    await completedOrder(ctx, 10); // ₹1,200 → 24, capped at 5
    expect((await wallet(ctx.customer)).available).toBe(5);

    await turnOn(ctx.admin, { firstOrderBonus: 0, minOrderPaiseToEarn: 0, maxCoinsPerOrder: null, excludedShopCategories: ['grocery'] });
    await completedOrder(ctx, 5);
    expect((await wallet(ctx.customer)).available).toBe(5);
  });
});

describe('return window and expiry', () => {
  it('earned coins wait as pending, then become usable', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin, { firstOrderBonus: 0, pendingDays: 7 });
    await completedOrder(ctx, 5);
    expect(await wallet(ctx.customer)).toMatchObject({ available: 0, pending: 12 });

    await rewards.runMaturing({ now: new Date(Date.now() + 8 * 86_400_000) });
    expect(await wallet(ctx.customer)).toMatchObject({ available: 12, pending: 0 });
    // Running it again changes nothing.
    await rewards.runMaturing({ now: new Date(Date.now() + 9 * 86_400_000) });
    expect(await wallet(ctx.customer)).toMatchObject({ available: 12, pending: 0 });
  });

  it('coins expire oldest-first, minus what was already spent', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin, { firstOrderBonus: 0, expiryDays: 30 });
    await completedOrder(ctx, 5); // 12 coins, expire in 30 days
    // 4 of them were taken off by an admin since.
    expectStatus(await call('post', `/admin/rewards/wallets/${ctx.customer.id}/adjust`, ctx.admin.auth, { coins: -4, reason: 'Correction' }), 200);

    await rewards.runExpiry({ now: new Date(Date.now() + 10 * 86_400_000) });
    expect((await wallet(ctx.customer)).available).toBe(8);
    await rewards.runExpiry({ now: new Date(Date.now() + 31 * 86_400_000) });
    expect(await wallet(ctx.customer)).toMatchObject({ available: 0, lifetimeExpired: 8 });
  });
});

describe('refunds', () => {
  it('money going back on an order takes back its coins, in proportion, once per refund', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin, { firstOrderBonus: 0 });
    const order = await completedOrder(ctx, 10, { online: true }); // ₹1,200 items → 24 coins
    const [o] = await sql('select total_paise from orders where id = $1', [order.id]);
    const [payment] = await sql(`select id from payments where order_id = $1 and status = 'paid'`, [order.id]);

    // A partial refund (e.g. a return) of half the order.
    await sql(
      `insert into refunds (order_id, payment_id, store_id, customer_id, amount_paise, currency, method, provider, reason, initiated_by, kind)
       values ($1, $5, $2, $3, $4, 'INR', 'provider', 'mock', 'Returned half', 'store', 'adjustment')`,
      [order.id, ctx.shop.store.id, ctx.customer.id, Math.floor(o.total_paise / 2), payment.id],
    );
    expect((await wallet(ctx.customer)).available).toBe(12);

    // The rest refunded: everything earned is gone, never more.
    await sql(
      `insert into refunds (order_id, payment_id, store_id, customer_id, amount_paise, currency, method, provider, reason, initiated_by, kind)
       values ($1, $5, $2, $3, $4, 'INR', 'provider', 'mock', 'Returned the rest', 'store', 'adjustment')`,
      [order.id, ctx.shop.store.id, ctx.customer.id, o.total_paise - Math.floor(o.total_paise / 2), payment.id],
    );
    expect(await wallet(ctx.customer)).toMatchObject({ available: 0, lifetimeEarned: 0 });
    expect(await sql(`select count(*)::int as n from reward_ledger where kind = 'reversal'`)).toEqual([{ n: 2 }]);
  });
});

describe('admin', () => {
  it('only admins reach the rewards admin', async () => {
    const ctx = await setup();
    expect((await call('get', '/admin/rewards/settings', ctx.customer.auth)).status).toBe(403);
    expect((await call('get', '/admin/rewards/settings')).status).toBe(401);
  });

  it('settings changes are logged with what changed', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin);
    const [log] = await sql(`select action, details from admin_actions where action = 'reward_settings_changed'`);
    expect(log.details.isActive).toEqual({ from: false, to: true });
  });

  it('a milestone needs both a count and a bonus', async () => {
    const ctx = await setup();
    const res = await call('put', '/admin/rewards/settings', ctx.admin.auth, { milestoneOrders: 5, milestoneBonus: 0 });
    expect(res.status).toBe(422);
  });

  it('manual credit and debit: reason required, logged, idempotent, never below zero', async () => {
    const ctx = await setup();
    const path = `/admin/rewards/wallets/${ctx.customer.id}/adjust`;
    expect((await call('post', path, ctx.admin.auth, { coins: 50 })).status).toBe(422);

    const once = { coins: 50, reason: 'Goodwill for a late order', idempotencyKey: 'click-12345678' };
    expectStatus(await call('post', path, ctx.admin.auth, once), 200);
    const again = expectStatus(await call('post', path, ctx.admin.auth, once), 200);
    expect(again.wallet.available).toBe(50);

    const tooMuch = await call('post', path, ctx.admin.auth, { coins: -60, reason: 'Fraud check' });
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.error.code).toBe('INSUFFICIENT_COINS');

    const detail = expectStatus(await call('get', `/admin/rewards/wallets/${ctx.customer.id}`, ctx.admin.auth), 200);
    expect(detail.entries).toEqual([expect.objectContaining({ kind: 'adjust_credit', coins: 50, byAdmin: true, reason: 'Goodwill for a late order' })]);
    expect(await sql(`select action from admin_actions where target_id = $1`, [ctx.customer.id])).toEqual([{ action: 'reward_coins_credited' }]);
  });

  it('suspending redemption is recorded and shown to the customer', async () => {
    const ctx = await setup();
    expectStatus(await call('post', `/admin/rewards/wallets/${ctx.customer.id}/suspend`, ctx.admin.auth, { reason: 'Suspected fraud' }), 200);
    expect(await wallet(ctx.customer)).toMatchObject({ redemptionSuspended: true });
    expect((await call('post', `/admin/rewards/wallets/${ctx.customer.id}/suspend`, ctx.admin.auth, { reason: 'Again please' })).status).toBe(409);
    expectStatus(await call('post', `/admin/rewards/wallets/${ctx.customer.id}/reinstate`, ctx.admin.auth, { reason: 'Checked, fine' }), 200);
    expect(await wallet(ctx.customer)).toMatchObject({ redemptionSuspended: false });
  });

  it('wallet search and the summary of coins outstanding', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin);
    await completedOrder(ctx, 5);
    const { wallets } = expectStatus(await call('get', '/admin/rewards/wallets?search=Asha', ctx.admin.auth), 200);
    expect(wallets).toEqual([expect.objectContaining({ customer: expect.objectContaining({ name: 'Asha Verma' }), wallet: expect.objectContaining({ available: 32 }) })]);
    const { summary } = expectStatus(await call('get', '/admin/rewards/summary', ctx.admin.auth), 200);
    expect(summary).toMatchObject({ issued: 32, outstanding: 32, liabilityPaise: 640, wallets: 1 });
  });
});

describe('safety', () => {
  it('the ledger cannot be edited or deleted', async () => {
    const ctx = await setup();
    await turnOn(ctx.admin);
    await completedOrder(ctx, 5);
    await expect(sql(`update reward_ledger set coins = 999`)).rejects.toThrow(/immutable/);
    await expect(sql(`delete from reward_ledger`)).rejects.toThrow(/immutable/);
  });

  it('concurrent debits cannot take a wallet below zero', async () => {
    const ctx = await setup();
    const path = `/admin/rewards/wallets/${ctx.customer.id}/adjust`;
    expectStatus(await call('post', path, ctx.admin.auth, { coins: 10, reason: 'Starting balance' }), 200);
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => call('post', path, ctx.admin.auth, { coins: -4, reason: `Debit ${i}`, idempotencyKey: `debit-key-${i}0000` })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    expect((await wallet(ctx.customer)).available).toBe(2);
  });
});
