/**
 * Coupon campaigns (migration 0061, spec §3.8 part 2), against real Postgres:
 * coupons grouped under one rupee budget; the budget stops every coupon in it
 * (at the quote and, under a lock, when the order is recorded), a cancelled
 * order gives its amount back, dates and on/off, CPSE vs shop scope, roles.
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
let phone = 9600000000;
async function person(name) {
  const c = await flow.newCustomer(name);
  await sql('update customers set phone = $2 where id = $1', [c.id, `+91${(phone += 1)}`]);
  return c;
}

/** A shop with rice (₹120/kg), an admin, and two CPSE coupons: ₹50 off and ₹30 off. */
async function setup() {
  const admin = await flow.newAdmin();
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 200 });
  const fifty = expectStatus(await call('post', '/admin/coupons', admin.auth, { code: 'FEST50', title: '₹50 off', discountType: 'flat', amountOffPaise: 5000, maxUsesPerCustomer: 10 }), 201).coupon;
  const thirty = expectStatus(await call('post', '/admin/coupons', admin.auth, { code: 'FEST30', title: '₹30 off', discountType: 'flat', amountOffPaise: 3000, maxUsesPerCustomer: 10 }), 201).coupon;
  return { admin, shop, rice, fifty, thirty };
}

/** A quote for 2 kg (the cart is filled first if empty). */
async function quote(ctx, customer, code) {
  const [{ n }] = await sql(`select count(*)::int as n from cart_items ci join carts c on c.id = ci.cart_id where c.customer_id = $1`, [customer.id]);
  if (!n) await flow.addToCart(customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 2);
  return expectStatus(await call('post', '/checkout/quote', customer.auth, { storeId: ctx.shop.store.id, fulfilmentMode: 'pickup', couponCode: code }), 200).quote;
}
async function order(ctx, customer, code) {
  await flow.addToCart(customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 2);
  return flow.placeOrder(customer, { storeId: ctx.shop.store.id, couponCode: code });
}
const campaign = (body) => ({ name: 'Diwali sale', budgetPaise: 10000, startsAt: soon(-1), endsAt: soon(24 * 60), ...body });

describe('CPSE coupon campaigns', () => {
  it('one budget across its coupons: when it is used up every coupon in it stops; a cancelled order gives its amount back', async () => {
    const ctx = await setup();
    const created = expectStatus(await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ couponIds: [ctx.fifty.id, ctx.thirty.id] })), 201).campaign;
    expect(created).toMatchObject({ state: 'running', fundedBy: 'cpse', spent: { paise: 0, remainingPaise: 10000 } });
    expect(created.coupons.map((c) => c.code).sort()).toEqual(['FEST30', 'FEST50']);

    const asha = await person('Asha');
    const ravi = await person('Ravi');
    const first = expectStatus(await order(ctx, asha, 'FEST50'), 201).order;
    expectStatus(await order(ctx, ravi, 'FEST30'), 201);
    // ₹80 of ₹100 used: ₹50 no longer fits, ₹30 does not either (₹20 left).
    expect((await quote(ctx, asha, 'FEST50')).blockers.map((b) => b.reason)).toContain('budget_used');
    const refused = await order(ctx, ravi, 'FEST30');
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body.error)).toContain('budget');

    const list = expectStatus(await call('get', '/admin/coupons/campaigns', ctx.admin.auth), 200).campaigns;
    expect(list[0].spent).toMatchObject({ paise: 8000, remainingPaise: 2000, uses: 2, customers: 2 });

    // The first order is cancelled: its ₹50 goes back to the budget.
    expectStatus(await call('post', `/orders/${first.id}/cancel`, asha.auth, {}), 200);
    expect((await quote(ctx, asha, 'FEST50')).benefits.coupon).toMatchObject({ applies: true, discountPaise: 5000 });
    expect(await sql(`select status, coupon_campaign_id is not null as stamped from coupon_redemptions order by created_at`))
      .toEqual([{ status: 'reversed', stamped: true }, { status: 'applied', stamped: true }]);
    // The campaign's running figure always equals the uses still applied.
    const [check] = await sql(`select spent_paise, coupon_campaign_spent(id) as summed from coupon_campaigns where id = $1`, [created.id]);
    expect(check).toEqual({ spent_paise: 3000, summed: 3000 });
  });

  it('the database refuses a use past the budget, or outside the campaign, whatever the quote said', async () => {
    const ctx = await setup();
    const c = expectStatus(await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ budgetPaise: 6000, couponIds: [ctx.fifty.id] })), 201).campaign;
    const asha = await person('Asha');
    const placed = expectStatus(await order(ctx, asha, 'FEST50'), 201).order;
    const [o] = await sql('select store_id from orders where id = $1', [placed.id]);
    const other = expectStatus(await order(ctx, asha, null), 201).order;
    const insert = () => sql(
      `insert into coupon_redemptions (coupon_id, order_id, customer_id, store_id, discount_paise) values ($1, $2, $3, $4, 5000)`,
      [ctx.fifty.id, other.id, asha.id, o.store_id],
    );
    await expect(insert()).rejects.toThrow(/COUPON_INVALID:budget_used/);
    await sql(`update coupon_campaigns set is_active = false where id = $1`, [c.id]);
    await expect(insert()).rejects.toThrow(/COUPON_INVALID:campaign_over/);
    // A use keeps the campaign it counted for, and its amounts.
    await expect(sql(`update coupon_redemptions set coupon_campaign_id = null`)).rejects.toThrow(/keeps its campaign/);
    await expect(sql(`update coupon_redemptions set discount_paise = 1`)).rejects.toThrow(/keeps its amounts/);
    await expect(sql(`update coupon_campaigns set store_id = $2 where id = $1`, [c.id, o.store_id])).rejects.toThrow(/keeps its shop/);
  });

  it('a switched-off or ended campaign stops its coupons; taking a coupon out frees it', async () => {
    const ctx = await setup();
    const c = expectStatus(await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ couponIds: [ctx.fifty.id] })), 201).campaign;
    const asha = await person('Asha');
    await flow.addToCart(asha, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 2);
    expectStatus(await call('patch', `/admin/coupons/campaigns/${c.id}`, ctx.admin.auth, { isActive: false }), 200);
    expect((await quote(ctx, asha, 'FEST50')).blockers.map((b) => b.reason)).toContain('campaign_over');
    const out = expectStatus(await call('patch', `/admin/coupons/campaigns/${c.id}`, ctx.admin.auth, { couponIds: [] }), 200).campaign;
    expect(out.coupons).toEqual([]);
    expect((await quote(ctx, asha, 'FEST50')).benefits.coupon).toMatchObject({ applies: true });
    const [log] = await sql(`select action from admin_actions where target_id = $1 order by created_at desc limit 1`, [c.id]);
    expect(log.action).toBe('coupon_campaign_changed');
  });

  it('checks dates, the budget floor, coupon scope and roles', async () => {
    const ctx = await setup();
    expect((await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ startsAt: soon(-60) }))).status).toBe(422);
    expect((await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ endsAt: soon(-5) }))).status).toBe(422);
    // A shop's coupon cannot join a CPSE campaign.
    const shopCoupon = expectStatus(await call('post', `/merchant/stores/${ctx.shop.store.id}/coupons`, ctx.shop.merchant, { code: 'SHOP10', title: '₹10 off', discountType: 'flat', amountOffPaise: 1000 }), 201).coupon;
    expect((await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ couponIds: [shopCoupon.id] }))).status).toBe(422);
    // A coupon is in one campaign at a time.
    const one = expectStatus(await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ couponIds: [ctx.fifty.id] })), 201).campaign;
    expect((await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ name: 'Two', couponIds: [ctx.fifty.id] }))).status).toBe(409);
    // A refused create leaves nothing behind.
    expect(await sql(`select count(*)::int as n from coupon_campaigns where name = 'Two'`)).toEqual([{ n: 0 }]);

    expectStatus(await order(ctx, await person('Asha'), 'FEST50'), 201);
    expect((await call('patch', `/admin/coupons/campaigns/${one.id}`, ctx.admin.auth, { budgetPaise: 4000 })).status).toBe(422);
    expectStatus(await call('patch', `/admin/coupons/campaigns/${one.id}`, ctx.admin.auth, { budgetPaise: 5000 }), 200);

    const support = await flow.newAdmin({ fullName: 'Support Person' });
    await sql(`update platform_admins set role = 'support' where id = $1`, [support.id]);
    expectStatus(await call('get', '/admin/coupons/campaigns', support.auth), 200);
    expect((await call('post', '/admin/coupons/campaigns', support.auth, campaign({}))).status).toBe(403);
  });
});

describe('more coupon campaign rules', () => {
  it('free delivery counts the delivery fee waived', async () => {
    const ctx = await setup();
    const free = expectStatus(await call('post', '/admin/coupons', ctx.admin.auth, { code: 'FREEDEL', title: 'Free delivery', discountType: 'free_delivery', maxUsesPerCustomer: 10 }), 201).coupon;
    const c = expectStatus(await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ budgetPaise: 5000, couponIds: [free.id] })), 201).campaign;
    const asha = await person('Asha');
    const address = await flow.addAddress(asha);
    await flow.addToCart(asha, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 2);
    expectStatus(await flow.placeOrder(asha, { storeId: ctx.shop.store.id, couponCode: 'FREEDEL', fulfilmentMode: 'delivery', addressId: address.id }), 201);
    const [row] = await sql('select spent_paise from coupon_campaigns where id = $1', [c.id]);
    expect(row.spent_paise).toBe(3000);
  });

  it('an ended campaign can only let its coupons go, and then they work alone', async () => {
    const ctx = await setup();
    const c = expectStatus(await call('post', '/admin/coupons/campaigns', ctx.admin.auth, campaign({ couponIds: [ctx.fifty.id] })), 201).campaign;
    await sql(`update coupon_campaigns set starts_at = now() - interval '2 days', ends_at = now() - interval '1 day' where id = $1`, [c.id]);
    const asha = await person('Asha');
    expect((await quote(ctx, asha, 'FEST50')).blockers.map((b) => b.reason)).toContain('campaign_over');
    expect((await call('patch', `/admin/coupons/campaigns/${c.id}`, ctx.admin.auth, { name: 'Late' })).status).toBe(409);
    expect((await call('patch', `/admin/coupons/campaigns/${c.id}`, ctx.admin.auth, { couponIds: [ctx.fifty.id, ctx.thirty.id] })).status).toBe(409);
    expectStatus(await call('patch', `/admin/coupons/campaigns/${c.id}`, ctx.admin.auth, { couponIds: [] }), 200);
    expect((await quote(ctx, asha, 'FEST50')).benefits.coupon).toMatchObject({ applies: true });
  });
});

describe('shop coupon campaigns', () => {
  it('a shop groups its own coupons; other shops get 404; CPSE coupons cannot join', async () => {
    const ctx = await setup();
    const base = `/merchant/stores/${ctx.shop.store.id}/coupon-campaigns`;
    const own = expectStatus(await call('post', `/merchant/stores/${ctx.shop.store.id}/coupons`, ctx.shop.merchant, { code: 'SHOP40', title: '₹40 off', discountType: 'flat', amountOffPaise: 4000, maxUsesPerCustomer: 5 }), 201).coupon;
    expect((await call('post', base, ctx.shop.merchant, campaign({ couponIds: [ctx.fifty.id] }))).status).toBe(422);
    const c = expectStatus(await call('post', base, ctx.shop.merchant, campaign({ name: 'Weekend', budgetPaise: 5000, couponIds: [own.id] })), 201).campaign;
    expect(c).toMatchObject({ fundedBy: 'shop', storeId: ctx.shop.store.id });

    const asha = await person('Asha');
    expectStatus(await order(ctx, asha, 'SHOP40'), 201);
    expect((await quote(ctx, asha, 'SHOP40')).blockers.map((b) => b.reason)).toContain('budget_used');
    expect(expectStatus(await call('get', base, ctx.shop.merchant), 200).campaigns[0].spent).toMatchObject({ paise: 4000, remainingPaise: 1000 });

    const other = await flow.openShop({ name: 'Other Shop' });
    expect((await call('patch', `/merchant/stores/${other.store.id}/coupon-campaigns/${c.id}`, other.merchant, { isActive: false })).status).toBe(404);
    expect((await call('patch', `/admin/coupons/campaigns/${c.id}`, ctx.admin.auth, { isActive: false })).status).toBe(404);
    expect(expectStatus(await call('get', '/admin/coupons/campaigns', ctx.admin.auth), 200).campaigns).toEqual([]);
  });
});
