/**
 * Reward analytics (migration 0067), against real Postgres: coins by kind,
 * by city, shop type and day, coin and coupon campaigns with budget used and
 * left, and the coupons that gave the most — for a range of India dates.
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
const indiaDay = (offsetDays = 0) => new Date(Date.now() + 330 * 60_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
let phone = 9700000000;
async function person(name) {
  const c = await flow.newCustomer(name);
  await sql('update customers set phone = $2 where id = $1', [c.id, `+91${(phone += 1)}`]);
  return c;
}

const report = async (admin, from = indiaDay(), to = indiaDay()) =>
  expectStatus(await call('get', `/admin/rewards/analytics?from=${from}&to=${to}`, admin.auth), 200);

async function story() {
  const admin = await flow.newAdmin();
  expectStatus(await call('put', '/admin/rewards/settings', admin.auth, {
    isActive: true, earnCoinsPer100: 2, coinValuePaise: 20, firstOrderBonus: 20,
    redemptionEnabled: true, maxRedeemPercent: 50, minRedeemCoins: 10,
  }), 200);
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 200 });
  const buy = async (customer, kg, extra = {}) => {
    await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, kg);
    return expectStatus(await flow.placeOrder(customer, { storeId: shop.store.id, ...extra }), 201).order;
  };

  // A CPSE double-coins campaign; Asha's first order earns 12 + 20 bonus + 12 campaign coins.
  expectStatus(await call('post', '/admin/rewards/campaigns', admin.auth, {
    name: 'Diwali double coins', kind: 'multiplier', multiplier: 2, budgetCoins: 1000, startsAt: soon(-1), endsAt: soon(24 * 60),
  }), 201);
  const asha = await person('Asha');
  const first = await buy(asha, 5); // ₹600
  await flow.fulfil(shop, first.id);

  // Asha uses 30 coins on one order, and 10 on another she then cancels.
  expectStatus(await call('post', `/admin/rewards/wallets/${asha.id}/adjust`, admin.auth, { coins: 100, reason: 'Goodwill' }), 200);
  await buy(asha, 2, { redeemCoins: 30 });
  const cancelled = await buy(asha, 2, { redeemCoins: 10 });
  expectStatus(await call('post', `/orders/${cancelled.id}/cancel`, asha.auth, {}), 200);

  // A CPSE coupon in a coupon campaign: Ravi uses ₹50 off.
  const fifty = expectStatus(await call('post', '/admin/coupons', admin.auth, { code: 'FEST50', title: '₹50 off', discountType: 'flat', amountOffPaise: 5000, maxUsesPerCustomer: 10 }), 201).coupon;
  expectStatus(await call('post', '/admin/coupons/campaigns', admin.auth, { name: 'Diwali sale', budgetPaise: 10000, startsAt: soon(-1), endsAt: soon(24 * 60), couponIds: [fifty.id] }), 201);
  const ravi = await person('Ravi');
  await buy(ravi, 2, { couponCode: 'FEST50' });

  return { admin, shop, asha, ravi };
}

describe('reward analytics', () => {
  it('adds up coins by kind, city, shop type and day, and campaigns with budget used and left', async () => {
    const { admin, shop } = await story();
    const r = await report(admin);
    const [{ shop_category: shopType }] = await sql('select shop_category::text from stores where id = $1', [shop.store.id]);

    expect(r).toMatchObject({ from: indiaDay(), to: indiaDay(), coinValuePaise: 20 });
    expect(r.totals).toEqual({
      earned: 12, bonus: 20, campaign: 12,
      usedAtShops: 40, returnedAtShops: 10, usedForVouchers: 0, returnedForVouchers: 0,
      reversed: 0, expired: 0, adjustedIn: 100, adjustedOut: 0,
      ordersEarning: 1, ordersWithCoins: 1,
      coinDiscountPaise: 600, coinDiscountPlatformPaise: 600, coinDiscountMerchantPaise: 0, voucherValuePaise: 0,
      couponUses: 1, couponUsesReversed: 0, couponDiscountPaise: 5000, couponWaivedDeliveryPaise: 0,
    });
    const place = { earned: 12, bonus: 20, campaign: 12, used: 30, reversed: 0, ordersEarning: 1, ordersWithCoins: 1, coinDiscountPaise: 600, couponUses: 1, couponDiscountPaise: 5000, couponWaivedDeliveryPaise: 0 };
    expect(r.byCity).toEqual([{ key: 'ludhiana', ...place }]);
    expect(r.byShopType).toEqual([{ key: shopType, ...place }]);
    expect(r.byDay).toEqual([{ day: indiaDay(), given: 44, used: 30, expired: 0 }]);

    expect(r.coinCampaigns).toEqual([expect.objectContaining({
      name: 'Diwali double coins', fundedBy: 'cpse', storeName: null, approved: true,
      givenCoins: 12, givenValuePaise: 240, takenBackCoins: 0, customers: 1, orders: 1,
      budgetCoins: 1000, spentCoins: 12, leftCoins: 988,
    })]);
    expect(r.couponCampaigns).toEqual([expect.objectContaining({
      name: 'Diwali sale', fundedBy: 'cpse', uses: 1, givenPaise: 5000, budgetPaise: 10000, spentPaise: 5000, leftPaise: 5000,
    })]);
    expect(r.coupons).toEqual([expect.objectContaining({ code: 'FEST50', fundedBy: 'cpse', storeName: null, uses: 1, reversedUses: 0, discountPaise: 5000 })]);
    // Only totals: no customer is named anywhere in the report.
    expect(JSON.stringify(r)).not.toMatch(/Asha|Ravi|\+91/);
  });

  it('lists a campaign that ended before the period but gave coins in it', async () => {
    const { admin } = await story();
    await sql(`update reward_campaigns set starts_at = now() - interval '10 days', ends_at = now() - interval '5 days'`);
    const r = await report(admin);
    expect(r.totals.campaign).toBe(12);
    expect(r.coinCampaigns).toEqual([expect.objectContaining({ name: 'Diwali double coins', givenCoins: 12 })]);
  });

  it('a period with nothing in it is all zeros, and campaigns outside it are left out', async () => {
    const { admin } = await story();
    const r = await report(admin, indiaDay(-30), indiaDay(-20));
    expect(r.totals).toMatchObject({ earned: 0, bonus: 0, campaign: 0, usedAtShops: 0, couponUses: 0, ordersEarning: 0 });
    expect(r).toMatchObject({ byCity: [], byShopType: [], byDay: [], coinCampaigns: [], couponCampaigns: [], coupons: [] });
  });

  it('checks the dates and the permission', async () => {
    const admin = await flow.newAdmin();
    const customer = await flow.newCustomer();
    const get = (q, who = admin) => call('get', `/admin/rewards/analytics?${q}`, who.auth);
    expectStatus(await get(`from=${indiaDay()}&to=${indiaDay(-1)}`), 422);
    expectStatus(await get(`from=${indiaDay(-100)}&to=${indiaDay()}`), 422);
    expectStatus(await get('from=2026-02-30&to=2026-03-01'), 422);
    expectStatus(await get('from=yesterday&to=today'), 422);
    expectStatus(await get(`from=${indiaDay()}`), 422);
    expectStatus(await get(`from=${indiaDay()}&to=${indiaDay()}`, customer), 403);
  });
});
