/**
 * Rider bonuses, more than one delivery at a time, and payouts (migration
 * 0059), against real Postgres: peak and daily-target bonuses are paid once by
 * the database, follow their days, dates, zones and pause switch, keep their
 * amount when a rule changes, the limit holds in offers, admin assign and the
 * accept step, and a payout settles each line once.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql, createUser, authHeader } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { __mocks } = await import('../../src/modules/delivery/providers/index.js');
const { repairRiderEarnings } = await import('../../src/modules/delivery/delivery.service.js');
const { indiaTime } = await import('../../src/modules/delivery/incentives.service.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
  __mocks.rapido.__reset();
  __mocks.uber_direct.__reset();
});

async function newRider(name = 'Ravi Kumar') {
  const id = await createUser({ fullName: name, phone: '+919800000001' });
  await sql(
    `insert into riders (id, full_name, phone, vehicle_type, status, is_online, last_lat, last_lng, last_seen_at)
     values ($1, $2, '9800000001', 'scooter', 'approved', true, $3, 75.85, now())`,
    [id, name, 30.9 + 1 / 111],
  );
  return { id, auth: authHeader(id) };
}

/** Delivery on, one shop at (30.9, 75.85). */
async function setup(settings = {}) {
  const admin = await flow.newAdmin();
  expectStatus(await call('put', '/admin/delivery/settings', admin.auth, { isActive: true, ...settings }), 200);
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 100 });
  return { admin, shop, rice };
}

/** A new customer's delivery order at the shop, accepted, with CPSE delivery requested. */
async function newOrder(ctx, name = 'Asha Verma') {
  const customer = await flow.newCustomer(name);
  const address = await flow.addAddress(customer);
  await flow.addToCart(customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 1);
  const { order } = expectStatus(await flow.placeOrder(customer, { storeId: ctx.shop.store.id, fulfilmentMode: 'delivery', addressId: address.id }), 201);
  const base = `/merchant/stores/${ctx.shop.store.id}/orders/${order.id}`;
  expectStatus(await call('post', `${base}/accept`, ctx.shop.merchant, {}), 200);
  const { delivery } = expectStatus(await call('post', `${base}/delivery`, ctx.shop.merchant, {}), 200);
  return { customer, order, base, deliveryId: delivery.id };
}

const offersFor = async (rider) => expectStatus(await call('get', '/rider/offers', rider.auth), 200).offers;

async function accept(rider, job) {
  const offer = (await offersFor(rider)).find((o) => o.pickup && o.id);
  expect(offer).toBeTruthy();
  expectStatus(await call('post', `/rider/offers/${offer.id}/accept`, rider.auth, {}), 200);
  return job;
}

async function finish(ctx, rider, job) {
  const view = expectStatus(await call('get', `${job.base}/delivery`, ctx.shop.merchant), 200).delivery;
  const tracking = expectStatus(await call('get', `/orders/${job.order.id}/delivery`, job.customer.auth), 200).delivery;
  expectStatus(await call('post', `/rider/deliveries/${job.deliveryId}/picked-up`, rider.auth, { otp: view.pickupOtp }), 200);
  expectStatus(await call('post', `/rider/deliveries/${job.deliveryId}/delivered`, rider.auth, { otp: tracking.dropOtp }), 200);
}

async function deliverOne(ctx, rider, name) {
  const job = await newOrder(ctx, name);
  await accept(rider, job);
  await finish(ctx, rider, job);
  return job;
}

const lines = (riderId) => sql(`select kind, amount_paise, note from rider_earnings where rider_id = $1 order by created_at, kind`, [riderId]);
const allDay = { startTime: '00:00', endTime: '23:59' };
const notNow = () => (indiaTime().time < '12:00' ? { startTime: '13:00', endTime: '14:00' } : { startTime: '01:00', endTime: '02:00' });
const peak = (ctx, body) => call('post', '/admin/delivery/incentives', ctx.admin.auth, { kind: 'peak', name: 'Evening rush', amountPaise: 2000, ...allDay, ...body });

// A peak window can't include 23:59:xx, so the all-day peak tests sit out the last two minutes of the day.
const lateNight = indiaTime().time >= '23:58';

describe.skipIf(lateNight)('peak-hour bonus', () => {
  it('a delivery finished inside the window earns the bonus once, shown on the offer and in earnings', async () => {
    const ctx = await setup();
    const rider = await newRider();
    const { rule } = expectStatus(await peak(ctx, {}), 201);
    expect(rule).toMatchObject({ kind: 'peak', amountPaise: 2000, startTime: '00:00', endTime: '23:59', isActive: true, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] });

    const job = await newOrder(ctx);
    const [offer] = await offersFor(rider);
    expect(offer.bonusPaise).toBe(2000);
    await accept(rider, job);
    await finish(ctx, rider, job);

    const got = await lines(rider.id);
    expect(got.map((l) => l.kind).sort()).toEqual(['delivery', 'peak_bonus']);
    expect(got.find((l) => l.kind === 'peak_bonus')).toMatchObject({ amount_paise: 2000, note: 'Evening rush' });

    // Asking again writes nothing.
    expect((await sql(`select post_rider_earnings($1, 'delivery') as n`, [job.deliveryId]))[0].n).toBe(0);
    expect(await lines(rider.id)).toHaveLength(2);

    const pay = expectStatus(await call('get', '/rider/earnings', rider.auth), 200);
    expect(pay.summary.deliveries).toBe(1);
    expect(pay.earnings.find((e) => e.kind === 'peak_bonus')).toMatchObject({ amountPaise: 2000, note: 'Evening rush', paid: false });

    const today = expectStatus(await call('get', '/rider/incentives', rider.auth), 200);
    expect(today.bonuses).toEqual([expect.objectContaining({ name: 'Evening rush', state: 'now', earnedPaise: 2000 })]);
  });

  it('pays nothing outside the window, on other days, before or after its dates, or while paused', async () => {
    const ctx = await setup();
    const rider = await newRider();
    const { dow, date } = indiaTime();
    expectStatus(await peak(ctx, { name: 'Other hours', ...notNow() }), 201);
    expectStatus(await peak(ctx, { name: 'Other day', daysOfWeek: [(dow + 1) % 7] }), 201);
    await sql(`insert into rider_incentive_rules (name, kind, amount_paise, start_time, end_time, starts_on, ends_on)
               values ('Ended', 'peak', 2000, '00:00', '23:59', '2026-01-01', '2026-01-31')`);
    expect((await peak(ctx, { name: 'Back-dated', startsOn: '2026-01-01' })).status).toBe(422);
    const { rule: paused } = expectStatus(await peak(ctx, { name: 'Paused' }), 201);
    expectStatus(await call('patch', `/admin/delivery/incentives/${paused.id}`, ctx.admin.auth, { isActive: false }), 200);
    const tomorrow = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    expectStatus(await peak(ctx, { name: 'Not yet', startsOn: tomorrow }), 201);

    const job = await newOrder(ctx);
    expect((await offersFor(rider))[0].bonusPaise).toBe(0);
    await accept(rider, job);
    await finish(ctx, rider, job);
    expect((await lines(rider.id)).map((l) => l.kind)).toEqual(['delivery']);
  });

  it('a zone bonus counts only deliveries picked up inside the zone', async () => {
    const ctx = await setup();
    const rider = await newRider();
    const far = expectStatus(await call('post', '/admin/delivery/zones', ctx.admin.auth, { name: 'Far away', centreLat: 28.6, centreLng: 77.2, radiusKm: 5 }), 201).zone;
    const near = expectStatus(await call('post', '/admin/delivery/zones', ctx.admin.auth, { name: 'Model Town', centreLat: 30.9, centreLng: 75.85, radiusKm: 3 }), 201).zone;
    expectStatus(await peak(ctx, { name: 'Far bonus', zoneId: far.id, amountPaise: 5000 }), 201);
    expectStatus(await peak(ctx, { name: 'Local bonus', zoneId: near.id, amountPaise: 1500 }), 201);

    await deliverOne(ctx, rider);
    const bonus = (await lines(rider.id)).filter((l) => l.kind === 'peak_bonus');
    expect(bonus).toEqual([expect.objectContaining({ amount_paise: 1500, note: 'Local bonus' })]);
  });

  it('changing a rule later never changes a bonus already earned', async () => {
    const ctx = await setup();
    const rider = await newRider();
    const { rule } = expectStatus(await peak(ctx, {}), 201);
    await deliverOne(ctx, rider);
    expectStatus(await call('patch', `/admin/delivery/incentives/${rule.id}`, ctx.admin.auth, { amountPaise: 9000, name: 'Renamed' }), 200);
    expect((await lines(rider.id)).find((l) => l.kind === 'peak_bonus')).toMatchObject({ amount_paise: 2000, note: 'Evening rush' });
    // The ledger itself refuses edits and deletes.
    await expect(sql(`update rider_earnings set amount_paise = 1 where rider_id = $1`, [rider.id])).rejects.toThrow(/never changed/);
    await expect(sql(`delete from rider_earnings where rider_id = $1`, [rider.id])).rejects.toThrow(/never deleted/);
  });
});

describe('daily target bonus', () => {
  it('is paid once, on the delivery that reaches the target, with progress for the rider', async () => {
    const ctx = await setup({ maxActiveDeliveries: 1 });
    const rider = await newRider();
    expectStatus(await call('post', '/admin/delivery/incentives', ctx.admin.auth, { kind: 'daily_target', name: '2 a day', amountPaise: 10000, targetDeliveries: 2 }), 201);

    await deliverOne(ctx, rider, 'First Customer');
    expect((await lines(rider.id)).map((l) => l.kind)).toEqual(['delivery']);
    expect(expectStatus(await call('get', '/rider/incentives', rider.auth), 200).bonuses[0]).toMatchObject({ state: 'open', progress: 1, targetDeliveries: 2 });

    const second = await deliverOne(ctx, rider, 'Second Customer');
    await deliverOne(ctx, rider, 'Third Customer');
    const targets = await sql(`select request_id, amount_paise from rider_earnings where rider_id = $1 and kind = 'target_bonus'`, [rider.id]);
    expect(targets).toEqual([{ request_id: second.deliveryId, amount_paise: 10000 }]);
    expect(expectStatus(await call('get', '/rider/incentives', rider.auth), 200).bonuses[0]).toMatchObject({ state: 'earned', progress: 2, earnedPaise: 10000 });
  });
});

describe('more than one delivery at a time', () => {
  it('at the default of 1 a busy rider gets no new offer and cannot be assigned', async () => {
    const ctx = await setup();
    const rider = await newRider();
    await accept(rider, await newOrder(ctx, 'First Customer'));
    const second = await newOrder(ctx, 'Second Customer');
    expect(await offersFor(rider)).toHaveLength(0);
    const res = await call('post', `/admin/delivery/requests/${second.deliveryId}/assign`, ctx.admin.auth, { riderId: rider.id });
    expect(res.status).toBe(409);
  });

  it('raised to 2, a rider carries two; the accept step itself checks the limit', async () => {
    const ctx = await setup({ maxActiveDeliveries: 2 });
    const rider = await newRider();
    await accept(rider, await newOrder(ctx, 'First Customer'));
    await newOrder(ctx, 'Second Customer');
    const [offer] = await offersFor(rider);
    expect(offer).toBeTruthy();
    // The admin lowers the limit while the offer is open: the database refuses the accept.
    expectStatus(await call('put', '/admin/delivery/settings', ctx.admin.auth, { maxActiveDeliveries: 1 }), 200);
    const res = await call('post', `/rider/offers/${offer.id}/accept`, rider.auth, {});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RIDER_BUSY');

    expectStatus(await call('put', '/admin/delivery/settings', ctx.admin.auth, { maxActiveDeliveries: 2 }), 200);
    const third = await newOrder(ctx, 'Third Customer');
    const again = (await offersFor(rider)).length ? null : await call('post', `/admin/delivery/requests/${third.deliveryId}/assign`, ctx.admin.auth, { riderId: rider.id });
    if (again) expectStatus(again, 200);
    else expectStatus(await call('post', `/rider/offers/${(await offersFor(rider))[0].id}/accept`, rider.auth, {}), 200);
    const active = expectStatus(await call('get', '/rider/deliveries?scope=active', rider.auth), 200);
    expect(active.data?.deliveries ?? active.deliveries).toHaveLength(2);
  });

  it('is limited to 1–5', async () => {
    const ctx = await setup();
    expect((await call('put', '/admin/delivery/settings', ctx.admin.auth, { maxActiveDeliveries: 6 })).status).toBe(422);
  });
});

describe.skipIf(lateNight)('payouts and repairs', () => {
  it('a reference is used once per rider; two admins paying at once settle the lines once', async () => {
    const ctx = await setup();
    const rider = await newRider();
    expectStatus(await peak(ctx, {}), 201);
    await deliverOne(ctx, rider);
    const owed = expectStatus(await call('get', '/rider/earnings', rider.auth), 200).summary.unpaidPaise;

    const [a, b] = await Promise.all([
      call('post', `/admin/riders/${rider.id}/payouts`, ctx.admin.auth, { reference: 'UPI-A' }),
      call('post', `/admin/riders/${rider.id}/payouts`, ctx.admin.auth, { reference: 'UPI-B' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const payouts = await sql('select amount_paise, earnings_count from rider_payouts where rider_id = $1', [rider.id]);
    expect(payouts).toEqual([{ amount_paise: owed, earnings_count: 2 }]);

    await deliverOne(ctx, rider, 'Second Customer');
    const used = (await sql('select reference from rider_payouts where rider_id = $1', [rider.id]))[0].reference;
    const dup = await call('post', `/admin/riders/${rider.id}/payouts`, ctx.admin.auth, { reference: used });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toMatch(/reference/);
  });

  it('a finished delivery with no pay line is paid by the repair job, bonuses included', async () => {
    const ctx = await setup();
    const rider = await newRider();
    expectStatus(await peak(ctx, {}), 201);
    const job = await newOrder(ctx);
    await accept(rider, job);
    // Finished outside the app (e.g. the app stopped between the two steps).
    await sql(`update delivery_requests set status = 'delivered', delivered_at = now() where id = $1`, [job.deliveryId]);
    expect(await lines(rider.id)).toHaveLength(0);
    expect(await repairRiderEarnings()).toEqual({ repaired: 1 });
    expect((await lines(rider.id)).map((l) => l.kind).sort()).toEqual(['delivery', 'peak_bonus']);
    expect(await repairRiderEarnings()).toEqual({ repaired: 0 });
  });
});

describe('admin: bonus rules', () => {
  it('checks the shape, needs delivery.manage to change, and is logged', async () => {
    const ctx = await setup();
    expect((await peak(ctx, { startTime: '20:00', endTime: '19:00' })).status).toBe(422);
    expect((await call('post', '/admin/delivery/incentives', ctx.admin.auth, { kind: 'daily_target', name: 'No target', amountPaise: 100 })).status).toBe(422);
    const { rule } = expectStatus(await call('post', '/admin/delivery/incentives', ctx.admin.auth, { kind: 'daily_target', name: '5 a day', amountPaise: 5000, targetDeliveries: 5 }), 201);
    const bad = await call('patch', `/admin/delivery/incentives/${rule.id}`, ctx.admin.auth, { startTime: '10:00' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('INVALID_INCENTIVE');
    expect((await call('patch', '/admin/delivery/incentives/00000000-0000-4000-8000-000000000000', ctx.admin.auth, { isActive: false })).status).toBe(404);

    const support = await flow.newAdmin({ fullName: 'Support Person' });
    await sql(`update platform_admins set role = 'support' where id = $1`, [support.id]);
    expect((await call('get', '/admin/delivery/incentives', support.auth)).status).toBe(200);
    expect((await call('post', '/admin/delivery/incentives', support.auth, { kind: 'daily_target', name: 'x2', amountPaise: 100, targetDeliveries: 2 })).status).toBe(403);

    const log = await sql(`select action from admin_actions where action like 'rider_incentive_%' order by created_at`);
    expect(log.map((l) => l.action)).toEqual(['rider_incentive_created']);
    expectStatus(await call('patch', `/admin/delivery/incentives/${rule.id}`, ctx.admin.auth, { amountPaise: 6000 }), 200);
    expect((await sql(`select count(*)::int as n from admin_actions where action = 'rider_incentive_changed'`))[0].n).toBe(1);
  });
});

describe('cancellation pay, corrections and the limit in the database', () => {
  it('cancellation pay is written once, and the repair job pays one that was missed', async () => {
    const ctx = await setup();
    const rider = await newRider();
    const first = await accept(rider, await newOrder(ctx, 'First Customer'));
    expectStatus(await call('post', `${first.base}/delivery/cancel`, ctx.shop.merchant, { reason: 'Customer will collect' }), 200);
    expect((await sql(`select post_rider_earnings($1, 'cancellation') as n`, [first.deliveryId]))[0].n).toBe(0);
    expect((await lines(rider.id)).map((l) => l.kind)).toEqual(['cancellation']);

    // Called off outside the app: no pay line yet; the job adds it.
    const second = await accept(rider, await newOrder(ctx, 'Second Customer'));
    await sql(`update delivery_requests set status = 'cancelled', cancelled_at = now() where id = $1`, [second.deliveryId]);
    await repairRiderEarnings();
    expect((await lines(rider.id)).map((l) => l.kind)).toEqual(['cancellation', 'cancellation']);
    // A delivery that was never the rider's to finish is not paid.
    expect((await sql(`select post_rider_earnings($1, 'delivery') as n`, [second.deliveryId]))[0].n).toBe(0);
  });

  it('two deliveries posted at the same moment earn one daily target bonus', async () => {
    const ctx = await setup({ maxActiveDeliveries: 2 });
    const rider = await newRider();
    expectStatus(await call('post', '/admin/delivery/incentives', ctx.admin.auth, { kind: 'daily_target', name: '2 a day', amountPaise: 10000, targetDeliveries: 2 }), 201);
    const a = await accept(rider, await newOrder(ctx, 'First Customer'));
    const b = await accept(rider, await newOrder(ctx, 'Second Customer'));
    await sql(`update delivery_requests set status = 'delivered', delivered_at = now() where id = any($1)`, [[a.deliveryId, b.deliveryId]]);
    await Promise.all([
      sql(`select post_rider_earnings($1, 'delivery')`, [a.deliveryId]),
      sql(`select post_rider_earnings($1, 'delivery')`, [b.deliveryId]),
    ]);
    const kinds = (await lines(rider.id)).map((l) => l.kind).sort();
    expect(kinds).toEqual(['delivery', 'delivery', 'target_bonus']);
  });

  it('a correction is a new signed line with a reason, posted once per key, and counted in the payout', async () => {
    const ctx = await setup();
    const rider = await newRider();
    await accept(rider, await newOrder(ctx));
    const job = (await sql(`select id from delivery_requests where rider_id = $1`, [rider.id]))[0];
    await sql(`update delivery_requests set status = 'delivered', delivered_at = now() where id = $1`, [job.id]);
    await sql(`select post_rider_earnings($1, 'delivery')`, [job.id]);
    const owed = (await sql(`select sum(amount_paise)::int as n from rider_earnings where rider_id = $1`, [rider.id]))[0].n;

    const body = { amountPaise: -500, note: 'Per-km rate was set too high', key: 'fix-2026-12-18-a' };
    expectStatus(await call('post', `/admin/riders/${rider.id}/adjustments`, ctx.admin.auth, body), 201);
    expectStatus(await call('post', `/admin/riders/${rider.id}/adjustments`, ctx.admin.auth, body), 201);
    const adjustments = await sql(`select amount_paise, note, request_id from rider_earnings where rider_id = $1 and kind = 'adjustment'`, [rider.id]);
    expect(adjustments).toEqual([{ amount_paise: -500, note: 'Per-km rate was set too high', request_id: null }]);
    expect((await sql(`select count(*)::int as n from admin_actions where action = 'rider_earning_adjusted'`))[0].n).toBe(1);
    expect((await call('post', `/admin/riders/${rider.id}/adjustments`, ctx.admin.auth, { ...body, amountPaise: 0, key: 'zero-amount' })).status).toBe(422);

    const paid = expectStatus(await call('post', `/admin/riders/${rider.id}/payouts`, ctx.admin.auth, { reference: 'UPI-ADJ' }), 201);
    expect(paid.earnings.payouts[0]).toMatchObject({ amountPaise: owed - 500, earningsCount: 2 });
    await expect(sql(`update rider_payouts set amount_paise = 1 where rider_id = $1`, [rider.id])).rejects.toThrow(/never changed/);
  });

  it('the database refuses giving a rider more deliveries than the limit, whoever writes it', async () => {
    const ctx = await setup();
    const rider = await newRider();
    await accept(rider, await newOrder(ctx, 'First Customer'));
    const second = await newOrder(ctx, 'Second Customer');
    await expect(sql(`update delivery_requests set status = 'assigned', rider_id = $1, provider = 'own_fleet' where id = $2`, [rider.id, second.deliveryId]))
      .rejects.toThrow(/as many deliveries as allowed/);
  });

  it('a bonus cannot start in the past', async () => {
    const ctx = await setup();
    const res = await call('post', '/admin/delivery/incentives', ctx.admin.auth, { kind: 'daily_target', name: 'Old', amountPaise: 100, targetDeliveries: 2, startsOn: '2026-01-01' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INVALID_INCENTIVE');
  });
});
