/**
 * Platform coupons and referrals (migration 0055), against real Postgres:
 * a CPSE-wide coupon works at any shop under the same rules and row lock as a
 * shop coupon, can be limited to shop types and kept apart from coins; a
 * referral pays both friends once, when the new customer's first order
 * completes, and never for self-referrals or late codes.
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

let phone = 9700000000;
async function person(name) {
  const c = await flow.newCustomer(name);
  await sql('update customers set phone = $2 where id = $1', [c.id, `+91${(phone += 1)}`]);
  return c;
}

async function shopWithRice(name = 'Sharma Kirana', shopCategory = 'grocery') {
  const shop = await flow.openShop({ name, shopCategory });
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 50 });
  return { shop, rice };
}

const quote = async (customer, storeId, body = {}) =>
  expectStatus(await call('post', '/checkout/quote', customer.auth, { storeId, fulfilmentMode: 'pickup', ...body }), 200).quote;

describe('platform coupons', () => {
  const FLAT50 = { code: 'CPSE50', title: '₹50 off on CPSE', discountType: 'flat', amountOffPaise: 5000, minOrderPaise: 20000 };

  it('an admin creates one; it works at any shop, once per customer, and is re-checked when the order is placed', async () => {
    const admin = await flow.newAdmin();
    const created = expectStatus(await call('post', '/admin/coupons', admin.auth, FLAT50), 201).coupon;
    expect(created).toMatchObject({ code: 'CPSE50', uses: 0, audience: 'all' });

    const a = await shopWithRice('Shop A');
    const b = await shopWithRice('Shop B');
    const customer = await person('Asha');
    await flow.addToCart(customer, a.shop.store.id, a.rice.product.id, a.rice.kg.id, 2);
    await flow.addToCart(customer, b.shop.store.id, b.rice.product.id, b.rice.kg.id, 2);

    const q = await quote(customer, a.shop.store.id, { couponCode: 'cpse50' });
    expect(q.benefits.coupon).toMatchObject({ code: 'CPSE50', applies: true, isPlatform: true, discountPaise: 5000 });
    expectStatus(await flow.placeOrder(customer, { storeId: a.shop.store.id, couponCode: 'CPSE50' }), 201);
    expect(await sql('select discount_paise from coupon_redemptions')).toEqual([{ discount_paise: 5000 }]);

    const again = await quote(customer, b.shop.store.id, { couponCode: 'CPSE50' });
    expect(again.blockers.map((x) => x.reason)).toContain('already_used');

    const list = expectStatus(await call('get', '/admin/coupons', admin.auth), 200).coupons;
    expect(list[0]).toMatchObject({ uses: 1, discountGivenPaise: 5000 });
  });

  it('can be limited to some shop types, and the order re-checks that too', async () => {
    const admin = await flow.newAdmin();
    expectStatus(await call('post', '/admin/coupons', admin.auth, { ...FLAT50, code: 'MEDS', shopCategories: ['pharmacy'] }), 201);
    const { shop, rice } = await shopWithRice('Grocer', 'grocery');
    const customer = await person('Asha');
    await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, 2);
    const q = await quote(customer, shop.store.id, { couponCode: 'MEDS' });
    expect(q.blockers[0]).toMatchObject({ code: 'COUPON_INVALID', reason: 'not_here' });
  });

  it('"new customers" means new to CPSE, not just to this shop', async () => {
    const admin = await flow.newAdmin();
    expectStatus(await call('post', '/admin/coupons', admin.auth, { ...FLAT50, code: 'WELCOME', audience: 'new' }), 201);
    const a = await shopWithRice('Shop A');
    const b = await shopWithRice('Shop B');
    const customer = await person('Asha');
    await flow.addToCart(customer, a.shop.store.id, a.rice.product.id, a.rice.kg.id, 2);
    const { order } = expectStatus(await flow.placeOrder(customer, { storeId: a.shop.store.id }), 201);
    await flow.fulfil(a.shop, order.id);
    await flow.addToCart(customer, b.shop.store.id, b.rice.product.id, b.rice.kg.id, 2);
    const q = await quote(customer, b.shop.store.id, { couponCode: 'WELCOME' });
    expect(q.blockers[0]).toMatchObject({ code: 'COUPON_INVALID', reason: 'audience_new' });
  });

  it('a coupon that does not combine with coins says so at checkout', async () => {
    const admin = await flow.newAdmin();
    expectStatus(await call('put', '/admin/rewards/settings', admin.auth, { redemptionEnabled: true, maxRedeemPercent: 50 }), 200);
    expectStatus(await call('post', '/admin/coupons', admin.auth, { ...FLAT50, code: 'NOCOINS', stackableWithCoins: false }), 201);
    const { shop, rice } = await shopWithRice();
    const customer = await person('Asha');
    expectStatus(await call('post', `/admin/rewards/wallets/${customer.id}/adjust`, admin.auth, { coins: 100, reason: 'Starting coins' }), 200);
    await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, 3);
    const q = await quote(customer, shop.store.id, { couponCode: 'NOCOINS', redeemCoins: 50 });
    expect(q.coins.reason).toBe('not_with_coupons');
    expect(q.canPlaceOrder).toBe(false);
  });

  it('codes are unique; only roles that configure rewards can create or change one', async () => {
    const admin = await flow.newAdmin();
    const { coupon } = expectStatus(await call('post', '/admin/coupons', admin.auth, FLAT50), 201);
    expect((await call('post', '/admin/coupons', admin.auth, FLAT50)).body.error.code).toBe('COUPON_CODE_TAKEN');
    const support = await flow.newAdmin({ fullName: 'Support' });
    await sql(`update platform_admins set role = 'support' where id = $1`, [support.id]);
    expect((await call('post', '/admin/coupons', support.auth, { ...FLAT50, code: 'OTHER' })).status).toBe(403);
    const off = expectStatus(await call('patch', `/admin/coupons/${coupon.id}`, admin.auth, { isActive: false }), 200).coupon;
    expect(off.isActive).toBe(false);
    expect(await sql(`select action from admin_actions where target_type = 'coupon' order by created_at`)).toEqual([
      { action: 'platform_coupon_created' }, { action: 'platform_coupon_changed' },
    ]);
  });
});

describe('referrals', () => {
  async function setup(rules = {}) {
    const admin = await flow.newAdmin();
    expectStatus(await call('put', '/admin/rewards/settings', admin.auth, { referralEnabled: true, referrerBonus: 50, refereeBonus: 25, ...rules }), 200);
    const { shop, rice } = await shopWithRice();
    const referrer = await person('Ravi');
    const friend = await person('Meena');
    return { admin, shop, rice, referrer, friend };
  }
  const wallet = async (c) => expectStatus(await call('get', '/me/rewards', c.auth), 200).wallet;
  const codeOf = async (c) => expectStatus(await call('get', '/me/referral', c.auth), 200).code;

  it('pays both friends once, when the new customer completes their first order', async () => {
    const ctx = await setup();
    const code = await codeOf(ctx.referrer);
    expect(code).toMatch(/^[A-Z0-9]{8}$/);
    expect(await codeOf(ctx.referrer)).toBe(code);

    const applied = expectStatus(await call('post', '/me/referral/apply', ctx.friend.auth, { code: code.toLowerCase() }), 200);
    expect(applied).toMatchObject({ referredBy: { status: 'pending' }, canEnterCode: false });

    await flow.addToCart(ctx.friend, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 2);
    const { order } = expectStatus(await flow.placeOrder(ctx.friend, { storeId: ctx.shop.store.id }), 201);
    expect((await wallet(ctx.referrer)).available).toBe(0);
    await flow.fulfil(ctx.shop, order.id);

    expect((await wallet(ctx.friend)).available).toBe(25);
    expect((await wallet(ctx.referrer)).available).toBe(50);
    const mine = expectStatus(await call('get', '/me/referral', ctx.referrer.auth), 200);
    expect(mine.invited).toEqual([expect.objectContaining({ name: 'Meena', status: 'rewarded' })]);

    // A second completed order pays nothing more.
    await flow.addToCart(ctx.friend, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 1);
    const second = expectStatus(await flow.placeOrder(ctx.friend, { storeId: ctx.shop.store.id }), 201);
    await flow.fulfil(ctx.shop, second.order.id);
    expect((await wallet(ctx.referrer)).available).toBe(50);
  });

  it('refuses your own code, a second code, an unknown code, and a code after your first order', async () => {
    const ctx = await setup();
    const code = await codeOf(ctx.referrer);
    const apply = (c, value) => call('post', '/me/referral/apply', c.auth, { code: value });
    expect((await apply(ctx.referrer, code)).body.error.code).toBe('REFERRAL_SELF');
    expect((await apply(ctx.friend, 'ZZZZZZZZ')).body.error.code).toBe('REFERRAL_CODE_INVALID');
    expectStatus(await apply(ctx.friend, code), 200);
    const other = await person('Other');
    expect((await apply(ctx.friend, await codeOf(other))).status).toBe(409);

    const late = await person('Late');
    await flow.addToCart(late, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 1);
    expectStatus(await flow.placeOrder(late, { storeId: ctx.shop.store.id }), 201);
    expect((await apply(late, code)).body.error.code).toBe('REFERRAL_TOO_LATE');

    // Same phone on both accounts: one person, not a friend.
    const twin = await person('Twin');
    await sql('update customers set phone = (select phone from customers where id = $2) where id = $1', [twin.id, ctx.referrer.id]);
    expect((await apply(twin, code)).body.error.code).toBe('REFERRAL_SELF');
  });

  it('an admin can stop a suspicious referral before it pays; nothing is paid while referrals are off', async () => {
    const ctx = await setup();
    const code = await codeOf(ctx.referrer);
    expectStatus(await call('post', '/me/referral/apply', ctx.friend.auth, { code }), 200);
    const { referrals } = expectStatus(await call('get', '/admin/referrals', ctx.admin.auth), 200);
    expectStatus(await call('post', `/admin/referrals/${referrals[0].id}/reject`, ctx.admin.auth, { reason: 'Same device as referrer' }), 200);

    await flow.addToCart(ctx.friend, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 2);
    const { order } = expectStatus(await flow.placeOrder(ctx.friend, { storeId: ctx.shop.store.id }), 201);
    await flow.fulfil(ctx.shop, order.id);
    expect((await wallet(ctx.referrer)).available).toBe(0);

    expectStatus(await call('put', '/admin/rewards/settings', ctx.admin.auth, { referralEnabled: false }), 200);
    const newcomer = await person('New');
    expect((await call('post', '/me/referral/apply', newcomer.auth, { code })).body.error.code).toBe('REFERRALS_OFF');
  });
});
