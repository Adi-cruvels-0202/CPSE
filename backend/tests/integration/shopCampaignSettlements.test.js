/**
 * Collecting what shops owe for their own coin campaigns (migration 0064),
 * against real Postgres: the balance from grants, refunds and settlements;
 * recording collections and write-offs once, never above what is owed; and
 * who may see and record them.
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

const soon = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();

/** A shop running its own approved campaign: 30 bonus coins (₹6 at 20 paise) per order, paid by the shop. */
async function setup() {
  const admin = await flow.newAdmin();
  expectStatus(await call('put', '/admin/rewards/settings', admin.auth, { isActive: true, earnCoinsPer100: 2, coinValuePaise: 20, firstOrderBonus: 0 }), 200);
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 200 });
  const customer = await flow.newCustomer();
  const campaign = expectStatus(await call('post', `/merchant/stores/${shop.store.id}/campaigns`, shop.merchant, {
    name: 'Shop week', kind: 'bonus', bonusCoins: 30, budgetCoins: 3000, startsAt: soon(-1), endsAt: soon(600),
  }), 201).campaign;
  expectStatus(await call('patch', `/admin/rewards/campaigns/${campaign.id}`, admin.auth, { approved: true }), 200);
  return { admin, shop, rice, customer };
}

async function completedOrder(ctx, { online = false } = {}) {
  await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 5);
  const { order } = expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, ...(online ? { paymentMethod: 'online' } : {}) }), 201);
  if (online) await flow.payOnline(ctx.customer, order.id);
  await flow.fulfil(ctx.shop, order.id);
  return order;
}

async function refundInFull(ctx, order) {
  const [o] = await sql('select total_paise from orders where id = $1', [order.id]);
  const [payment] = await sql(`select id from payments where order_id = $1 and status = 'paid'`, [order.id]);
  await sql(
    `insert into refunds (order_id, payment_id, store_id, customer_id, amount_paise, currency, method, provider, reason, initiated_by, kind)
     values ($1, $5, $2, $3, $4, 'INR', 'provider', 'mock', 'Returned', 'store', 'adjustment')`,
    [order.id, ctx.shop.store.id, ctx.customer.id, o.total_paise, payment.id],
  );
}

let keys = 0;
const key = () => `test-key-${Date.now()}-${(keys += 1)}`;
const settle = (ctx, body, who = ctx.admin) =>
  call('post', `/admin/finance/shop-campaigns/${ctx.shop.store.id}/settlements`, who.auth, { idempotencyKey: key(), ...body });
const list = async (ctx) => expectStatus(await call('get', '/admin/finance/shop-campaigns', ctx.admin.auth), 200);
const statement = async (ctx) => expectStatus(await call('get', `/admin/finance/shop-campaigns/${ctx.shop.store.id}`, ctx.admin.auth), 200);

describe('what a shop owes', () => {
  it('is the value its campaign gave, less refunds and what was collected or written off', async () => {
    const ctx = await setup();
    await completedOrder(ctx);
    const refunded = await completedOrder(ctx, { online: true });
    await completedOrder(ctx);
    await refundInFull(ctx, refunded);

    const before = await list(ctx);
    expect(before.ready).toBe(true);
    expect(before.shops).toEqual([expect.objectContaining({
      storeId: ctx.shop.store.id, chargedPaise: 1800, refundedPaise: 600, collectedPaise: 0, waivedPaise: 0, owedPaise: 1200, grants: 3,
    })]);
    expect(before.totals).toEqual({ owedPaise: 1200, creditPaise: 0, collectedPaise: 0, waivedPaise: 0 });

    const paid = expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 1000, reference: 'UTR123' }), 201);
    expect(paid.balance).toMatchObject({ collectedPaise: 1000, owedPaise: 200 });
    const waived = expectStatus(await settle(ctx, { kind: 'waived', amountPaise: 200, note: 'Goodwill for the first month' }), 201);
    expect(waived.balance).toMatchObject({ waivedPaise: 200, owedPaise: 0 });

    const s = await statement(ctx);
    expect(s.campaigns).toEqual([expect.objectContaining({ name: 'Shop week', coinsGiven: 90, coinsTakenBack: 30, chargedPaise: 1800, refundedPaise: 600 })]);
    expect(s.settlements.map((x) => [x.kind, x.amountPaise, x.owedBeforePaise, x.reference])).toEqual([
      ['waived', 200, 200, null],
      ['collected', 1000, 1200, 'UTR123'],
    ]);
    expect(s.settlements[0].recordedBy).toBeTruthy();

    const log = await sql(`select action, target_id, reason, details from admin_actions where action like 'shop_campaign_%' order by created_at`);
    expect(log.map((l) => l.action)).toEqual(['shop_campaign_collected', 'shop_campaign_waived']);
    expect(log[1]).toMatchObject({ target_id: ctx.shop.store.id, reason: 'Goodwill for the first month' });
    expect(log[0].details).toMatchObject({ amountPaise: 1000, reference: 'UTR123' });
  });

  it('a refund after a collection leaves a credit, which stops further collection', async () => {
    const ctx = await setup();
    const order = await completedOrder(ctx, { online: true });
    expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 600, reference: 'UTR-1' }), 201);
    await refundInFull(ctx, order);
    const { shops, totals } = await list(ctx);
    expect(shops[0]).toMatchObject({ owedPaise: -600 });
    expect(totals).toMatchObject({ owedPaise: 0, creditPaise: 600 });
    expect((await settle(ctx, { kind: 'collected', amountPaise: 1, reference: 'UTR-2' })).status).toBe(409);
    // The next order's coins net against the credit.
    await completedOrder(ctx);
    expect((await list(ctx)).shops[0]).toMatchObject({ owedPaise: 0 });
  });

  it('a refund after a write-off does not become a credit; only money collected can', async () => {
    const ctx = await setup();
    const first = await completedOrder(ctx, { online: true });
    expectStatus(await settle(ctx, { kind: 'waived', amountPaise: 600, note: 'Launch goodwill' }), 201);
    await refundInFull(ctx, first);
    expect((await list(ctx)).shops[0]).toMatchObject({ refundedPaise: 600, waivedPaise: 600, waiverReleasedPaise: 600, waivedOpenPaise: 0, owedPaise: 0 });
    // The write-off was used up by the refund: the next charge is owed in full.
    await completedOrder(ctx);
    expect((await list(ctx)).shops[0]).toMatchObject({ owedPaise: 600 });

    // Mixed: 600 collected and 600 written off, then both orders refunded: only the 600 paid is a credit.
    const b = await setup();
    const o1 = await completedOrder(b, { online: true });
    const o2 = await completedOrder(b, { online: true });
    expectStatus(await settle(b, { kind: 'collected', amountPaise: 600, reference: 'UTR-M' }), 201);
    expectStatus(await settle(b, { kind: 'waived', amountPaise: 600, note: 'Split the cost' }), 201);
    await refundInFull(b, o1);
    await refundInFull(b, o2);
    const shop = (await list(b)).shops.find((x) => x.storeId === b.shop.store.id);
    expect(shop).toMatchObject({ owedPaise: -600 });
  });

  it('a credit can be paid back to the shop, and any entry corrected', async () => {
    const ctx = await setup();
    const order = await completedOrder(ctx, { online: true });
    const paid = expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 600, reference: 'UTR-1' }), 201);
    await refundInFull(ctx, order);
    expect((await settle(ctx, { kind: 'credit_paid', amountPaise: 601, reference: 'NEFT-9' })).status).toBe(422);
    expectStatus(await settle(ctx, { kind: 'credit_paid', amountPaise: 600, reference: 'NEFT-9' }), 201);
    expect((await list(ctx)).shops[0]).toMatchObject({ creditPaidPaise: 600, owedPaise: 0 });
    expect((await settle(ctx, { kind: 'credit_paid', amountPaise: 1, reference: 'NEFT-10' })).status).toBe(409);

    // The collection's payment bounced: correct it, and the shop owes it again (less the payback, now owed back too).
    expect((await settle(ctx, { kind: 'correction', amountPaise: 601, note: 'Bounced', correctsId: paid.settlementId })).status).toBe(422);
    const fixed = expectStatus(await settle(ctx, { kind: 'correction', amountPaise: 600, note: 'Bounced', correctsId: paid.settlementId }), 201);
    expect(fixed.balance).toMatchObject({ correctedCollectedPaise: 600, owedPaise: 600 });
    expect((await settle(ctx, { kind: 'correction', amountPaise: 1, note: 'Again', correctsId: paid.settlementId })).status).toBe(422);
    expect((await settle(ctx, { kind: 'correction', amountPaise: 1, note: 'Bad', correctsId: fixed.settlementId })).status).toBe(422);
    expect((await settle(ctx, { kind: 'collected', amountPaise: 1, reference: 'U', correctsId: paid.settlementId })).status).toBe(422);
    const log = await sql(`select action from admin_actions where action like 'shop_campaign_%' order by created_at`);
    expect(log.map((l) => l.action)).toEqual(['shop_campaign_collected', 'shop_campaign_credit_paid', 'shop_campaign_corrected']);
  });

  it('a write-off refunds used up cannot be corrected, and correcting one takes back only its own standing part', async () => {
    const ctx = await setup();
    const first = await completedOrder(ctx, { online: true });
    const a = expectStatus(await settle(ctx, { kind: 'waived', amountPaise: 600, note: 'A' }), 201);
    await refundInFull(ctx, first);
    await completedOrder(ctx);
    const b = expectStatus(await settle(ctx, { kind: 'waived', amountPaise: 600, note: 'B' }), 201);
    expect(b.balance).toMatchObject({ owedPaise: 0, waivedOpenPaise: 600 });
    expect(b.settlements.map((x) => [x.note, x.openPaise])).toEqual([['B', 600], ['A', 0]]);
    expect((await settle(ctx, { kind: 'correction', amountPaise: 600, note: 'A was wrong', correctsId: a.settlementId })).status).toBe(409);
    const fixed = expectStatus(await settle(ctx, { kind: 'correction', amountPaise: 200, note: 'B too big', correctsId: b.settlementId }), 201);
    expect(fixed.balance).toMatchObject({ owedPaise: 200, waivedOpenPaise: 400, correctedWaivedPaise: 200 });
    const s = fixed.balance;
    expect(s.chargedPaise - s.refundedPaise - s.collectedPaise - s.waivedPaise + s.creditPaidPaise + s.correctedCollectedPaise
      + s.correctedWaivedPaise - s.correctedCreditPaidPaise + s.waiverReleasedPaise).toBe(s.owedPaise);
  });

  it('a corrected payback nets against a standing write-off before it is a credit', async () => {
    const ctx = await setup();
    const order = await completedOrder(ctx, { online: true });
    expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 600, reference: 'UTR-1' }), 201);
    await refundInFull(ctx, order);
    const back = expectStatus(await settle(ctx, { kind: 'credit_paid', amountPaise: 600, reference: 'NEFT-1' }), 201);
    await completedOrder(ctx);
    expectStatus(await settle(ctx, { kind: 'waived', amountPaise: 600, note: 'Goodwill' }), 201);
    // The payback bounced: the shop's 600 credit comes back, but first it cancels the 600 still written off.
    const fixed = expectStatus(await settle(ctx, { kind: 'correction', amountPaise: 600, note: 'Bounced', correctsId: back.settlementId }), 201);
    expect(fixed.balance).toMatchObject({ owedPaise: 0, waivedOpenPaise: 0, waiverReleasedPaise: 600 });
  });
});

describe('recording', () => {
  it('a key used again with other details, or for another shop, is refused', async () => {
    const ctx = await setup();
    await completedOrder(ctx);
    const idempotencyKey = key();
    expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 500, reference: 'UTR-A', idempotencyKey }), 201);
    const changed = await settle(ctx, { kind: 'collected', amountPaise: 600, reference: 'UTR-A', idempotencyKey });
    expect(changed.status).toBe(409);
    expect(changed.body.error.message).toMatch(/different details/);
    const other = await flow.openShop();
    const elsewhere = await call('post', `/admin/finance/shop-campaigns/${other.store.id}/settlements`, ctx.admin.auth,
      { kind: 'collected', amountPaise: 500, reference: 'UTR-A', idempotencyKey });
    expect(elsewhere.status).toBe(409);
    expect(await sql('select count(*)::int as n from shop_campaign_settlements')).toEqual([{ n: 1 }]);
  });

  it('records once per key, never above what is owed, and each reference once', async () => {
    const ctx = await setup();
    await completedOrder(ctx);
    const idempotencyKey = key();
    const first = expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 400, reference: 'UTR-A', idempotencyKey }), 201);
    const again = expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 400, reference: 'UTR-A', idempotencyKey }), 201);
    expect(again.settlementId).toBe(first.settlementId);
    expect(await sql('select count(*)::int as n from shop_campaign_settlements')).toEqual([{ n: 1 }]);
    expect(await sql(`select count(*)::int as n from admin_actions where action = 'shop_campaign_collected'`)).toEqual([{ n: 1 }]);

    const over = await settle(ctx, { kind: 'collected', amountPaise: 201, reference: 'UTR-B' });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('ABOVE_OWED');
    expect((await settle(ctx, { kind: 'collected', amountPaise: 100, reference: 'UTR-A' })).status).toBe(409);
    expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 200, reference: 'UTR-B' }), 201);
    expect((await settle(ctx, { kind: 'collected', amountPaise: 1, reference: 'UTR-C' })).status).toBe(409);
  });

  it('two admins collecting the whole amount at once record it once', async () => {
    const ctx = await setup();
    await completedOrder(ctx);
    const results = await Promise.all([
      settle(ctx, { kind: 'collected', amountPaise: 600, reference: 'UTR-X' }),
      settle(ctx, { kind: 'collected', amountPaise: 600, reference: 'UTR-Y' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await sql('select coalesce(sum(amount_paise), 0)::int as n from shop_campaign_settlements')).toEqual([{ n: 600 }]);
  });

  it('settlements cannot be changed or deleted', async () => {
    const ctx = await setup();
    await completedOrder(ctx);
    expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 600, reference: 'UTR-1' }), 201);
    await expect(sql('update shop_campaign_settlements set amount_paise = 1')).rejects.toThrow(/append-only/);
    await expect(sql('delete from shop_campaign_settlements')).rejects.toThrow(/append-only/);
  });

  it('an admin who recorded a collection can still be removed; the record keeps their id', async () => {
    const ctx = await setup();
    await completedOrder(ctx);
    const finance = await flow.newAdmin();
    expectStatus(await settle(ctx, { kind: 'collected', amountPaise: 600, reference: 'UTR-1' }, finance), 201);
    await sql('delete from platform_admins where id = $1', [finance.id]);
    expect(await sql('select recorded_by from shop_campaign_settlements')).toEqual([{ recorded_by: finance.id }]);
    expect((await statement(ctx)).settlements[0].recordedBy).toBe('Admin');
  });

  it('checks the body, the shop and the permissions', async () => {
    const ctx = await setup();
    await completedOrder(ctx);
    expect((await settle(ctx, { kind: 'collected', amountPaise: 100 })).status).toBe(422); // no reference
    expect((await settle(ctx, { kind: 'waived', amountPaise: 100 })).status).toBe(422); // no reason
    expect((await settle(ctx, { kind: 'collected', amountPaise: 0, reference: 'U' })).status).toBe(422);
    expect((await settle(ctx, { kind: 'collected', amountPaise: 12.5, reference: 'U' })).status).toBe(422);
    expect((await settle(ctx, { kind: 'refunded', amountPaise: 100, reference: 'U' })).status).toBe(422);
    expect((await call('post', `/admin/finance/shop-campaigns/${ctx.shop.store.id}/settlements`, ctx.admin.auth,
      { kind: 'collected', amountPaise: 100, reference: 'U' })).status).toBe(422); // no key

    const missing = '00000000-0000-4000-8000-000000000000';
    expect((await call('get', `/admin/finance/shop-campaigns/${missing}`, ctx.admin.auth)).status).toBe(404);
    expect((await call('post', `/admin/finance/shop-campaigns/${missing}/settlements`, ctx.admin.auth,
      { kind: 'collected', amountPaise: 100, reference: 'U', idempotencyKey: key() })).status).toBe(404);

    // Operations can see neither; support can't either; a customer or the shop can't.
    const ops = await flow.newAdmin();
    await sql(`update platform_admins set role = 'operations' where id = $1`, [ops.id]);
    expect((await call('get', '/admin/finance/shop-campaigns', ops.auth)).status).toBe(403);
    expect((await settle(ctx, { kind: 'collected', amountPaise: 100, reference: 'U' }, ops)).status).toBe(403);
    expect((await call('get', '/admin/finance/shop-campaigns', ctx.customer.auth)).status).toBe(403);
    expect((await call('get', '/admin/finance/shop-campaigns', ctx.shop.merchant)).status).toBe(403);
    expect(await sql('select count(*)::int as n from shop_campaign_settlements')).toEqual([{ n: 0 }]);
  });

  it('downloads the balances as CSV', async () => {
    const ctx = await setup();
    await completedOrder(ctx);
    const res = await call('get', '/admin/finance/shop-campaigns.csv', ctx.admin.auth);
    expect(res.status).toBe(200);
    const text = typeof res.body === 'string' ? res.body : res.text;
    expect(text.split('\r\n')[0]).toBe('shop,charged_rupees,refunded_rupees,collected_rupees,waived_rupees,credit_paid_rupees,corrected_collected_rupees,corrected_waived_rupees,corrected_credit_paid_rupees,waiver_released_rupees,owed_rupees,grants,last_grant_at,last_settlement_at');
    expect(text).toContain(',6.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,6.00,1,');
  });
});
