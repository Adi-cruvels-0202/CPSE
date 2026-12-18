/**
 * Admin → Delivery → Reports (spec §1.8), against real Postgres: figures by
 * partner, zone and day, India-date edges, failure and cancellation reasons
 * with who stopped them, filters, limits, and a CSV with no customer details.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql, createUser } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
});

const SHOP = { lat: 30.9, lng: 75.85 };
const FAR = { lat: 28.6, lng: 77.2 };

/** A shop, a customer and `n` orders to hang deliveries on. */
async function setup(n = 6) {
  const admin = await flow.newAdmin();
  // The partner list is created the first time it is read.
  expectStatus(await call('get', '/admin/delivery/providers', admin.auth), 200);
  const shop = await flow.openShop({ name: '=SUM(A1) Kirana' });
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 100 });
  const customer = await flow.newCustomer('Asha Secretname');
  const orders = [];
  for (let i = 0; i < n; i += 1) {
    await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, 1);
    orders.push(expectStatus(await flow.placeOrder(customer, { storeId: shop.store.id }), 201).order);
  }
  const riderId = await createUser({ fullName: 'Report Rider', phone: '+919800000009' });
  await sql(`insert into riders (id, full_name, phone, vehicle_type, status) values ($1, 'Report Rider', '9800000009', 'scooter', 'approved')`, [riderId]);
  return { admin, shop, customer, orders, riderId };
}

/** A delivery request with exact times (UTC ISO strings) and outcome. */
async function delivery(ctx, order, { status, provider, at, pickedUpAt = null, deliveredAt = null, fee = 3000, cost = null, place = SHOP, reason = null, rider = false, stoppedBy = null }) {
  const [row] = await sql(
    `insert into delivery_requests (order_id, store_id, status, provider, rider_id, pickup_lat, pickup_lng, distance_km, customer_fee_paise, provider_cost_paise,
       pickup_otp, drop_otp, created_at, picked_up_at, delivered_at, failed_at, cancelled_at, failure_reason, cancel_reason)
     values ($1, $2, $3, $4, $5, $6, $7, 2.5, $8, $9, '1111', '2222', $10, $11, $12,
       case when $3 = 'failed' then $10::timestamptz + interval '20 minutes' end,
       case when $3 = 'cancelled' then $10::timestamptz + interval '10 minutes' end,
       case when $3 = 'failed' then $13 end, case when $3 = 'cancelled' then $13 end)
     returning id`,
    [order.id, ctx.shop.store.id, status, provider, rider ? ctx.riderId : null, place.lat, place.lng, fee, cost, at, pickedUpAt, deliveredAt, reason],
  );
  if (stoppedBy) {
    await sql(`insert into delivery_status_history (request_id, from_status, to_status, source) values ($1, 'searching', $2, $3)`, [row.id, status, stoppedBy]);
  }
  return row.id;
}

const report = async (ctx, query) => expectStatus(await call('get', `/admin/delivery/reports?${new URLSearchParams(query)}`, ctx.admin.auth), 200).report;

describe('delivery reports', () => {
  it('adds up by partner, zone and day, with times, money in separate columns and failure reasons', async () => {
    const ctx = await setup();
    const zone = expectStatus(await call('post', '/admin/delivery/zones', ctx.admin.auth, { name: 'Model Town', centreLat: 30.9, centreLng: 75.85, radiusKm: 3 }), 201).zone;
    const [o1, o2, o3, o4, o5] = ctx.orders;
    // 11 Dec India time: a CPSE delivery (40 min to the door, 15 from pickup) with pay and a bonus.
    const own = await delivery(ctx, o1, { status: 'delivered', provider: 'own_fleet', rider: true, at: '2026-12-11T06:00:00Z', pickedUpAt: '2026-12-11T06:25:00Z', deliveredAt: '2026-12-11T06:40:00Z', fee: 3000 });
    await sql(`insert into rider_earnings (rider_id, request_id, kind, amount_paise) values ($1, $2, 'delivery', 5000)`, [ctx.riderId, own]);
    // A Rapido delivery outside every zone, costing 6,000.
    await delivery(ctx, o2, { status: 'delivered', provider: 'rapido', at: '2026-12-11T07:00:00Z', pickedUpAt: '2026-12-11T07:30:00Z', deliveredAt: '2026-12-11T08:00:00Z', fee: 4000, cost: 6000, place: FAR });
    // 12 Dec: a Rapido failure (cost not counted) and a shop cancellation of a CPSE trip.
    await delivery(ctx, o3, { status: 'failed', provider: 'rapido', at: '2026-12-12T05:00:00Z', cost: 6000, reason: 'Courier could not find the address', stoppedBy: 'provider' });
    await delivery(ctx, o4, { status: 'cancelled', provider: 'own_fleet', at: '2026-12-12T05:30:00Z', reason: 'Customer will collect', stoppedBy: 'merchant' });
    // Still on its way.
    await delivery(ctx, o5, { status: 'searching', provider: 'own_fleet', at: '2026-12-12T09:00:00Z' });

    const r = await report(ctx, { from: '2026-12-11', to: '2026-12-12' });
    expect(r.truncated).toBe(false);
    expect(r.totals).toMatchObject({
      total: 5, delivered: 2, failed: 1, cancelled: 1, open: 1, successRate: 50,
      avgMinutesToDoor: 50, avgMinutesPickupToDoor: 23,
      // One fee per order (5 orders, one at ₹40); the failed Rapido trip was never booked, so no cost at risk.
      customerFeePaise: 3000 * 4 + 4000, partnerCostPaise: 6000, partnerCostAtRiskPaise: 0, riderPayPaise: 5000, riderAdjustmentsPaise: 0,
    });
    expect(r.byProvider.find((p) => p.provider === 'own_fleet')).toMatchObject({ label: 'CPSE rider', total: 3, delivered: 1, cancelled: 1, riderPayPaise: 5000, partnerCostPaise: 0 });
    expect(r.byProvider.find((p) => p.provider === 'rapido')).toMatchObject({ total: 2, delivered: 1, failed: 1, successRate: 50, partnerCostPaise: 6000 });
    expect(r.byZone).toEqual(expect.arrayContaining([
      expect.objectContaining({ zoneId: zone.id, name: 'Model Town', total: 4 }),
      expect.objectContaining({ zoneId: null, name: 'Outside any zone', total: 1 }),
    ]));
    expect(r.byDay.map((d) => [d.date, d.total])).toEqual([['2026-12-11', 2], ['2026-12-12', 3]]);
    expect(r.failures.reasons).toEqual(expect.arrayContaining([
      { status: 'failed', reason: 'Courier could not find the address', count: 1 },
      { status: 'cancelled', reason: 'Customer will collect', count: 1 },
    ]));
    expect(r.failures.stoppedBy).toEqual(expect.arrayContaining([
      { source: 'provider', label: 'Partner', failed: 1, cancelled: 0 },
      { source: 'merchant', label: 'Shop', failed: 0, cancelled: 1 },
    ]));
    // Newest first: the cancellation (05:40) came after the failure (05:20).
    expect(r.failures.latest.map((l) => [l.status, l.providerLabel, l.stoppedBy])).toEqual([['cancelled', 'CPSE rider', 'Shop'], ['failed', 'Rapido', 'Partner']]);
    expect(r.failures.latest[0].storeName).toBe('=SUM(A1) Kirana');
  });

  it('counts by India date, and filters by partner and zone', async () => {
    const ctx = await setup(3);
    const [o1, o2, o3] = ctx.orders;
    // 18:40 UTC on 10 Dec is 00:10 on 11 Dec in India.
    await delivery(ctx, o1, { status: 'delivered', provider: 'own_fleet', at: '2026-12-10T18:40:00Z', deliveredAt: '2026-12-10T19:10:00Z' });
    // 18:20 UTC on 10 Dec is 23:50 on 10 Dec in India.
    await delivery(ctx, o2, { status: 'delivered', provider: 'rapido', at: '2026-12-10T18:20:00Z', deliveredAt: '2026-12-10T19:00:00Z', cost: 5000, place: FAR });
    await delivery(ctx, o3, { status: 'failed', provider: 'uber_direct', at: '2026-12-11T10:00:00Z', reason: 'No courier' });

    expect((await report(ctx, { from: '2026-12-11', to: '2026-12-11' })).totals.total).toBe(2);
    expect((await report(ctx, { from: '2026-12-10', to: '2026-12-10' })).totals.total).toBe(1);
    expect((await report(ctx, { from: '2026-12-10', to: '2026-12-11', provider: 'rapido' })).totals).toMatchObject({ total: 1, partnerCostPaise: 5000 });
    // No zones exist, so everything is outside any zone.
    expect((await report(ctx, { from: '2026-12-10', to: '2026-12-11', zoneId: 'none' })).totals.total).toBe(3);
  });

  it('checks the range and the caller', async () => {
    const ctx = await setup(0);
    const back = await call('get', '/admin/delivery/reports?from=2026-12-11&to=2026-12-01', ctx.admin.auth);
    expect(back.status).toBe(422);
    expect(back.body.error.code).toBe('INVALID_RANGE');
    expect((await call('get', '/admin/delivery/reports?from=2026-01-01&to=2026-12-31', ctx.admin.auth)).status).toBe(422);
    expect((await call('get', '/admin/delivery/reports?from=2026-12-01', ctx.admin.auth)).status).toBe(422);
    expect((await call('get', '/admin/delivery/reports?from=2026-12-01&to=2026-12-02', ctx.customer.auth)).status).toBe(403);
    const empty = await report(ctx, { from: '2026-12-01', to: '2026-12-02' });
    expect(empty.totals).toMatchObject({ total: 0, successRate: null, avgMinutesToDoor: null });
  });

  it('the CSV has one row per delivery, money in rupees, no customer details, and safe cells', async () => {
    const ctx = await setup(2);
    const [o1, o2] = ctx.orders;
    const own = await delivery(ctx, o1, { status: 'delivered', provider: 'own_fleet', rider: true, at: '2026-12-11T06:00:00Z', pickedUpAt: '2026-12-11T06:25:00Z', deliveredAt: '2026-12-11T06:40:00Z', fee: 3050 });
    await sql(`insert into rider_earnings (rider_id, request_id, kind, amount_paise) values ($1, $2, 'delivery', 4575)`, [ctx.riderId, own]);
    await delivery(ctx, o2, { status: 'cancelled', provider: 'own_fleet', at: '2026-12-11T07:00:00Z', reason: 'Shop closed early', stoppedBy: 'merchant' });

    const res = await call('get', '/admin/delivery/reports/export?from=2026-12-11&to=2026-12-11', ctx.admin.auth);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toContain('cpse-deliveries-2026-12-11-to-2026-12-11.csv');
    const lines = res.text.trim().split('\r\n');
    expect(lines[0]).toBe('asked_at_india,order_number,shop,partner,zone,status,distance_km,minutes_to_door,minutes_pickup_to_door,customer_fee_rupees,partner_cost_rupees,partner_cost_at_risk_rupees,rider_pay_rupees,stopped_by,reason,delivery_id');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('2026-12-11 11:30');
    expect(lines[1]).toContain(",'=SUM(A1) Kirana,");
    expect(lines[1]).toContain(',30.50,,,45.75,');
    expect(lines[2]).toContain('Shop,Shop closed early');
    expect(res.text).not.toMatch(/Secretname|9812345678|Model Town|45 Model/);
  });
});

describe('delivery reports: who pays what, once', () => {
  it('a re-requested order counts its fee once; a booked partner trip that failed is cost at risk; corrections are separate', async () => {
    const ctx = await setup(2);
    const [o1, o2] = ctx.orders;
    // The first attempt failed after Rapido booked and picked it up (a return); the shop asked again and a CPSE rider delivered.
    const returned = await delivery(ctx, o1, { status: 'failed', provider: 'rapido', at: '2026-12-11T05:00:00Z', fee: 3000, cost: 7000, reason: 'Returned: call 98765 43210 before coming', stoppedBy: 'provider' });
    await sql(`update delivery_requests set booking_ref = 'RAP-1', picked_up_at = created_at + interval '5 minutes' where id = $1`, [returned]);
    const second = await delivery(ctx, o1, { status: 'delivered', provider: 'own_fleet', rider: true, at: '2026-12-11T06:00:00Z', deliveredAt: '2026-12-11T06:30:00Z', fee: 3000 });
    await sql(`insert into rider_earnings (rider_id, request_id, kind, amount_paise) values ($1, $2, 'delivery', 5000)`, [ctx.riderId, second]);
    const [rule] = await sql(`insert into rider_incentive_rules (name, kind, amount_paise, start_time, end_time) values ('Rush', 'peak', 2000, '00:00', '23:59') returning id`);
    await sql(`insert into rider_earnings (rider_id, request_id, kind, amount_paise, incentive_rule_id, earned_on, note) values ($1, $2, 'peak_bonus', 2000, $3, '2026-12-11', 'Rush')`, [ctx.riderId, second, rule.id]);
    await sql(`insert into rider_earnings (rider_id, kind, amount_paise, note, adjustment_key, created_at) values ($1, 'adjustment', -700, 'Rate fix', 'fix-1', '2026-12-11T09:00:00Z')`, [ctx.riderId]);
    // A cancelled order: its delivery fee was refunded.
    await delivery(ctx, o2, { status: 'cancelled', provider: 'own_fleet', at: '2026-12-11T07:00:00Z', fee: 3000, reason: 'Order cancelled' });
    await sql(`update orders set status = 'cancelled' where id = $1`, [o2.id]);

    const r = await report(ctx, { from: '2026-12-11', to: '2026-12-11' });
    expect(r.totals).toMatchObject({ total: 3, customerFeePaise: 3000, partnerCostPaise: 0, partnerCostAtRiskPaise: 7000, riderPayPaise: 7000, riderAdjustmentsPaise: -700 });
    expect(r.byProvider.find((p) => p.provider === 'rapido')).toMatchObject({ customerFeePaise: 0, partnerCostAtRiskPaise: 7000 });
    expect(r.failures.reasons.map((x) => x.reason)).toContain('Returned: call •••• before coming');

    const csv = (await call('get', '/admin/delivery/reports/export?from=2026-12-11&to=2026-12-11', ctx.admin.auth)).text;
    expect(csv).not.toContain('98765');
    const fees = csv.trim().split('\r\n').slice(1).map((line) => line.split(',')[9]);
    expect(fees.map(Number).reduce((a, b) => a + b, 0)).toBe(30);
  });

  it('support staff see counts and times but no money, and cannot download', async () => {
    const ctx = await setup(1);
    await delivery(ctx, ctx.orders[0], { status: 'delivered', provider: 'own_fleet', at: '2026-12-11T06:00:00Z', deliveredAt: '2026-12-11T06:30:00Z' });
    const support = await flow.newAdmin({ fullName: 'Support Person' });
    await sql(`update platform_admins set role = 'support' where id = $1`, [support.id]);
    const r = expectStatus(await call('get', '/admin/delivery/reports?from=2026-12-11&to=2026-12-11', support.auth), 200).report;
    expect(r.includesMoney).toBe(false);
    expect(r.totals).toMatchObject({ total: 1, delivered: 1 });
    expect(r.totals).not.toHaveProperty('customerFeePaise');
    expect(r.byProvider[0]).not.toHaveProperty('riderPayPaise');
    expect((await call('get', '/admin/delivery/reports/export?from=2026-12-11&to=2026-12-11', support.auth)).status).toBe(403);
    const finance = await flow.newAdmin({ fullName: 'Finance Person' });
    await sql(`update platform_admins set role = 'finance' where id = $1`, [finance.id]);
    expect((await call('get', '/admin/delivery/reports/export?from=2026-12-11&to=2026-12-11', finance.auth)).status).toBe(200);
  });

  it('refuses impossible dates with 422', async () => {
    const ctx = await setup(0);
    for (const q of ['from=2026-02-31&to=2026-03-01', 'from=2026-13-01&to=2026-13-02']) {
      const res = await call('get', `/admin/delivery/reports?${q}`, ctx.admin.auth);
      expect(res.status).toBe(422);
    }
  });
});
