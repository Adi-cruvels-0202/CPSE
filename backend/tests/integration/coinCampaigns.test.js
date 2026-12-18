/**
 * Coin campaigns (migration 0060, spec §3.8), against real Postgres: double
 * and bonus coins on completed orders, the coin budget (never overspent, given
 * back by refunds), who and where a campaign covers, per-customer limits,
 * shop campaigns paid by the shop, what can change once a campaign starts,
 * roles, and the public store-page list.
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

async function setup({ coinsOn = true } = {}) {
  const admin = await flow.newAdmin();
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 200 });
  const customer = await flow.newCustomer();
  if (coinsOn) {
    expectStatus(await call('put', '/admin/rewards/settings', admin.auth, { isActive: true, earnCoinsPer100: 2, coinValuePaise: 20, firstOrderBonus: 0 }), 200);
  }
  return { admin, shop, rice, customer };
}

/** ₹120 a kg: 5 kg = ₹600 of items = 12 normal coins. */
async function placed(ctx, kg = 5, customer = ctx.customer) {
  await flow.addToCart(customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, kg);
  return expectStatus(await flow.placeOrder(customer, { storeId: ctx.shop.store.id }), 201).order;
}
async function completed(ctx, kg = 5, customer = ctx.customer) {
  const order = await placed(ctx, kg, customer);
  await flow.fulfil(ctx.shop, order.id);
  return order;
}

const cpse = (body) => ({ name: 'Diwali double coins', kind: 'multiplier', multiplier: 2, budgetCoins: 1000, startsAt: soon(-1), endsAt: soon(24 * 60), ...body });
const create = async (ctx, body) => expectStatus(await call('post', '/admin/rewards/campaigns', ctx.admin.auth, cpse(body)), 201).campaign;
const wallet = async (customer) => expectStatus(await call('get', '/me/rewards', customer.auth), 200).wallet;

describe('earning with campaigns', () => {
  it('double coins: the extra coins arrive with the order, recorded once with their value and who pays', async () => {
    const ctx = await setup();
    const campaign = await create(ctx);
    expect(campaign).toMatchObject({ state: 'running', fundedBy: 'cpse', spent: { coins: 0, remainingCoins: 1000 } });
    const order = await completed(ctx);

    expect(await wallet(ctx.customer)).toMatchObject({ available: 24 });
    const [grant] = await sql('select coins, coin_value_paise, value_paise, funded_by_store_id, order_id from reward_campaign_grants');
    expect(grant).toEqual({ coins: 12, coin_value_paise: 20, value_paise: 240, funded_by_store_id: null, order_id: order.id });
    const { entries } = expectStatus(await call('get', '/me/rewards/ledger', ctx.customer.auth), 200);
    expect(entries.find((e) => e.kind === 'bonus')).toMatchObject({ coins: 12 });
    const [note] = await sql(`select title, body from notifications where customer_id = $1 and payload->>'kind' = 'campaign_coins'`, [ctx.customer.id]);
    expect(note.title).toBe('12 extra CPSE coins');
    expect(note.body).toContain('Diwali double coins');

    const { campaigns } = expectStatus(await call('get', '/admin/rewards/campaigns', ctx.admin.auth), 200);
    expect(campaigns[0].spent).toEqual({ coins: 12, remainingCoins: 988, valuePaise: 240, customers: 1, orders: 1 });
  });

  it('never gives more than the budget: the last order gets what is left, then nothing', async () => {
    const ctx = await setup();
    await create(ctx, { kind: 'bonus', multiplier: undefined, bonusCoins: 10, budgetCoins: 15 });
    await completed(ctx);
    await completed(ctx);
    await completed(ctx);
    expect((await sql('select coins from reward_campaign_grants order by created_at')).map((g) => g.coins)).toEqual([10, 5]);
    expect(await wallet(ctx.customer)).toMatchObject({ available: 12 * 3 + 15 });
  });

  it('a refund takes the campaign coins back, and the budget gets them back', async () => {
    const ctx = await setup();
    await create(ctx, { kind: 'bonus', multiplier: undefined, bonusCoins: 10, budgetCoins: 10 });
    await flow.addToCart(ctx.customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 5);
    const { order } = expectStatus(await flow.placeOrder(ctx.customer, { storeId: ctx.shop.store.id, paymentMethod: 'online' }), 201);
    await flow.payOnline(ctx.customer, order.id);
    await flow.fulfil(ctx.shop, order.id);
    const [o] = await sql('select total_paise from orders where id = $1', [order.id]);
    const [payment] = await sql(`select id from payments where order_id = $1 and status = 'paid'`, [order.id]);
    await sql(
      `insert into refunds (order_id, payment_id, store_id, customer_id, amount_paise, currency, method, provider, reason, initiated_by, kind)
       values ($1, $5, $2, $3, $4, 'INR', 'provider', 'mock', 'Returned', 'store', 'adjustment')`,
      [order.id, ctx.shop.store.id, ctx.customer.id, o.total_paise, payment.id],
    );
    expect(await wallet(ctx.customer)).toMatchObject({ available: 0 });
    const { campaigns } = expectStatus(await call('get', '/admin/rewards/campaigns', ctx.admin.auth), 200);
    expect(campaigns[0].spent).toMatchObject({ coins: 0, remainingCoins: 10, valuePaise: 0 });
    // The budget is free again for the next order.
    await completed(ctx);
    expect(await sql('select count(*)::int as n from reward_campaign_grants')).toEqual([{ n: 2 }]);
  });

  it('covers only its shop types, cities, minimum, dates and per-customer limit', async () => {
    const ctx = await setup();
    await create(ctx, { name: 'Amritsar only', cities: ['Amritsar'] });
    await create(ctx, { name: 'Chemists only', shopCategories: ['pharmacy'] });
    await create(ctx, { name: 'Big baskets', kind: 'bonus', multiplier: undefined, bonusCoins: 50, minOrderPaise: 100000 });
    await completed(ctx);
    expect(await sql('select count(*)::int as n from reward_campaign_grants')).toEqual([{ n: 0 }]);

    // Placed before the campaign started: nothing, even though it completes during it.
    const early = await placed(ctx);
    const late = await create(ctx, { name: 'Ludhiana once', cities: [' LUDHIANA '], kind: 'bonus', multiplier: undefined, bonusCoins: 7, maxPerCustomer: 1 });
    await sql(`update reward_campaigns set starts_at = now() where id = $1`, [late.id]);
    await flow.fulfil(ctx.shop, early.id);
    expect(await sql('select count(*)::int as n from reward_campaign_grants')).toEqual([{ n: 0 }]);

    await completed(ctx);
    await completed(ctx);
    expect(await sql('select coins from reward_campaign_grants')).toEqual([{ coins: 7 }]);
  });

  it('an order placed before a campaign was switched off still gets its coins', async () => {
    const ctx = await setup();
    const c = await create(ctx, { kind: 'bonus', multiplier: undefined, bonusCoins: 9 });
    const before = await placed(ctx);
    await sql(`update orders set placed_at = now() - interval '1 second' where id = $1`, [before.id]);
    expectStatus(await call('patch', `/admin/rewards/campaigns/${c.id}`, ctx.admin.auth, { isActive: false }), 200);
    const after = await placed(ctx);
    await flow.fulfil(ctx.shop, before.id);
    await flow.fulfil(ctx.shop, after.id);
    expect(await sql('select order_id from reward_campaign_grants')).toEqual([{ order_id: before.id }]);
  });

  it('a switched-off campaign gives nothing; two campaigns can both apply', async () => {
    const ctx = await setup();
    const off = await create(ctx, { name: 'Off' });
    expectStatus(await call('patch', `/admin/rewards/campaigns/${off.id}`, ctx.admin.auth, { isActive: false }), 200);
    await create(ctx, { name: 'Weekend bonus', kind: 'bonus', multiplier: undefined, bonusCoins: 5 });
    await create(ctx, { name: 'Triple', multiplier: 3 });
    await completed(ctx);
    expect((await sql('select coins from reward_campaign_grants order by coins')).map((g) => g.coins)).toEqual([5, 24]);
  });
});

describe('shop campaigns', () => {
  it('a shop runs and pays for its own campaign; other shops cannot touch it; CPSE can switch it off', async () => {
    const ctx = await setup();
    const base = `/merchant/stores/${ctx.shop.store.id}/campaigns`;
    const mine = expectStatus(await call('post', base, ctx.shop.merchant, { name: 'Shop week', kind: 'bonus', bonusCoins: 30, budgetCoins: 300, startsAt: soon(-1), endsAt: soon(600) }), 201).campaign;
    expect(mine).toMatchObject({ fundedBy: 'shop', store: { id: ctx.shop.store.id }, approved: false, state: 'awaiting_approval' });
    // Nothing until CPSE approves it, and it is not advertised.
    await completed(ctx);
    expect(await sql('select count(*)::int as n from reward_campaign_grants')).toEqual([{ n: 0 }]);
    expect(expectStatus(await call('get', `/stores/${ctx.shop.store.slug}/campaigns`), 200).campaigns).toEqual([]);
    expect(expectStatus(await call('patch', `/admin/rewards/campaigns/${mine.id}`, ctx.admin.auth, { approved: true }), 200).campaign).toMatchObject({ approved: true, state: 'running' });
    // Shop campaigns cannot reach other shops' cities or types.
    expect((await call('post', base, ctx.shop.merchant, { name: 'x', kind: 'bonus', bonusCoins: 1, budgetCoins: 1, startsAt: soon(1), endsAt: soon(60), cities: ['delhi'] })).status).toBe(422);

    await completed(ctx);
    const [grant] = await sql('select coins, value_paise, funded_by_store_id from reward_campaign_grants');
    expect(grant).toEqual({ coins: 30, value_paise: 600, funded_by_store_id: ctx.shop.store.id });
    const list = expectStatus(await call('get', base, ctx.shop.merchant), 200).campaigns;
    expect(list[0].spent).toMatchObject({ coins: 30, valuePaise: 600 });

    // Once started, the shop can only raise the budget, and a new budget needs approval again.
    expect((await call('patch', `${base}/${mine.id}`, ctx.shop.merchant, { budgetCoins: 100 })).status).toBe(422);
    const raised = expectStatus(await call('patch', `${base}/${mine.id}`, ctx.shop.merchant, { budgetCoins: 400 }), 200).campaign;
    expect(raised).toMatchObject({ budgetCoins: 400, approved: false });
    expectStatus(await call('patch', `/admin/rewards/campaigns/${mine.id}`, ctx.admin.auth, { approved: true }), 200);

    const other = await flow.openShop({ name: 'Other Shop' });
    expect((await call('patch', `/merchant/stores/${other.store.id}/campaigns/${mine.id}`, other.merchant, { isActive: false })).status).toBe(404);
    expect((await call('get', base, other.merchant)).status).toBe(404);

    // CPSE can only switch a shop's campaign off or on, and the shop cannot override it.
    expect((await call('patch', `/admin/rewards/campaigns/${mine.id}`, ctx.admin.auth, { name: 'Renamed' })).status).toBe(409);
    expectStatus(await call('patch', `/admin/rewards/campaigns/${mine.id}`, ctx.admin.auth, { isActive: false }), 200);
    expect((await call('patch', `${base}/${mine.id}`, ctx.shop.merchant, { isActive: true })).status).toBe(409);
    const actions = await sql(`select action, target_type from admin_actions where target_id = $1`, [mine.id]);
    expect(actions).toContainEqual({ action: 'reward_campaign_changed', target_type: 'reward_campaign' });
  });

  it('a shop that does not take CPSE coins cannot run one', async () => {
    const ctx = await setup();
    expectStatus(await call('put', `/merchant/stores/${ctx.shop.store.id}/rewards`, ctx.shop.merchant, { acceptsCoins: false }), 200);
    const res = await call('post', `/merchant/stores/${ctx.shop.store.id}/campaigns`, ctx.shop.merchant, { name: 'x', kind: 'bonus', bonusCoins: 5, budgetCoins: 50, startsAt: soon(1), endsAt: soon(60) });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INVALID_CAMPAIGN');
  });
});

describe('rules for changing a campaign', () => {
  it('checks dates, budget and what is locked once it starts', async () => {
    const ctx = await setup();
    expect((await call('post', '/admin/rewards/campaigns', ctx.admin.auth, cpse({ startsAt: soon(-60) }))).status).toBe(422);
    expect((await call('post', '/admin/rewards/campaigns', ctx.admin.auth, cpse({ endsAt: soon(-2) }))).status).toBe(422);
    expect((await call('post', '/admin/rewards/campaigns', ctx.admin.auth, cpse({ multiplier: 1 }))).status).toBe(422);
    expect((await call('post', '/admin/rewards/campaigns', ctx.admin.auth, cpse({ kind: 'bonus' }))).status).toBe(422);

    const upcoming = await create(ctx, { startsAt: soon(60), endsAt: soon(120) });
    expect(upcoming.state).toBe('upcoming');
    expectStatus(await call('patch', `/admin/rewards/campaigns/${upcoming.id}`, ctx.admin.auth, { multiplier: 3, cities: ['ludhiana'] }), 200);

    const live = await create(ctx, { kind: 'bonus', multiplier: undefined, bonusCoins: 10, budgetCoins: 100 });
    await completed(ctx);
    expect((await call('patch', `/admin/rewards/campaigns/${live.id}`, ctx.admin.auth, { bonusCoins: 50 })).status).toBe(409);
    const low = await call('patch', `/admin/rewards/campaigns/${live.id}`, ctx.admin.auth, { budgetCoins: 5 });
    expect(low.status).toBe(422);
    const raised = expectStatus(await call('patch', `/admin/rewards/campaigns/${live.id}`, ctx.admin.auth, { budgetCoins: 500, name: 'Bigger' }), 200).campaign;
    expect(raised).toMatchObject({ budgetCoins: 500, name: 'Bigger', spent: { coins: 10, remainingCoins: 490 } });
    const [log] = await sql(`select action from admin_actions where target_id = $1 order by created_at`, [live.id]);
    expect(log.action).toBe('reward_campaign_created');
  });

  it('the database refuses a campaign with no multiplier or bonus, or cities not in lower case', async () => {
    const ctx = await setup();
    for (const [kind, mult, bonus, cities] of [['multiplier', null, null, null], ['bonus', null, null, null], ['bonus', null, 5, '{Pune}']]) {
      await expect(sql(
        `insert into reward_campaigns (name, kind, multiplier, bonus_coins, cities, budget_coins, starts_at, ends_at, created_by_type)
         values ('x', $1, $2, $3, $4, 10, now(), now() + interval '1 day', 'admin')`, [kind, mult, bonus, cities],
      )).rejects.toThrow(/check constraint/);
    }
    void ctx;
  });

  it('needs CPSE coins on, and the right role', async () => {
    const ctx = await setup({ coinsOn: false });
    expect((await call('post', '/admin/rewards/campaigns', ctx.admin.auth, cpse({}))).status).toBe(422);
    const support = await flow.newAdmin({ fullName: 'Support Person' });
    await sql(`update platform_admins set role = 'support' where id = $1`, [support.id]);
    expectStatus(await call('get', '/admin/rewards/campaigns', support.auth), 200);
    expect((await call('post', '/admin/rewards/campaigns', support.auth, cpse({}))).status).toBe(403);
    expect((await call('get', '/admin/rewards/campaigns', ctx.customer.auth)).status).toBe(403);
  });
});

describe('on the store page', () => {
  it('lists campaigns running now that cover the shop and still have budget', async () => {
    const ctx = await setup();
    const slug = ctx.shop.store.slug;
    await create(ctx, { name: 'Elsewhere', cities: ['delhi'] });
    await create(ctx, { name: 'Later', startsAt: soon(60), endsAt: soon(120) });
    const small = await create(ctx, { name: 'Small', kind: 'bonus', multiplier: undefined, bonusCoins: 5, budgetCoins: 5 });
    const page = expectStatus(await call('get', `/stores/${slug}/campaigns`), 200).campaigns;
    expect(page.map((c) => c.name)).toEqual(['Small']);
    expect(page[0]).not.toHaveProperty('spent');
    await completed(ctx);
    expect(expectStatus(await call('get', `/stores/${slug}/campaigns`), 200).campaigns.map((c) => c.id)).not.toContain(small.id);
    expect((await call('get', '/stores/no-such-shop/campaigns')).status).toBe(404);
  });
});
