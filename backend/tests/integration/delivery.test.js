/**
 * The delivery network (migration 0054), against real Postgres with the mock
 * partners: own riders first, offers that time out or are declined move on,
 * a partner when no rider takes it, codes at pickup and drop, the order
 * following the delivery, never two bookings for one parcel, signed and
 * de-duplicated webhooks, reconciliation of lost answers, cancellation,
 * rider accounts and payouts.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql, createUser, authHeader } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { __mocks } = await import('../../src/modules/delivery/providers/index.js');
const { sign } = await import('../../src/modules/delivery/providers/mock.partner.js');
const { reconcile } = await import('../../src/modules/delivery/delivery.service.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
  __mocks.rapido.__reset();
  __mocks.uber_direct.__reset();
});

/** An approved rider, online, `km`-ish north of the shop (30.9, 75.85). */
async function newRider(name = 'Ravi Kumar', { km = 1, online = true } = {}) {
  const id = await createUser({ fullName: name, phone: '+919800000001' });
  await sql(
    `insert into riders (id, full_name, phone, vehicle_type, status, is_online, last_lat, last_lng, last_seen_at)
     values ($1, $2, '9800000001', 'scooter', 'approved', $3, $4, 75.85, now())`,
    [id, name, online, 30.9 + km / 111],
  );
  return { id, auth: authHeader(id) };
}

async function setup({ settings = {}, partners = [] } = {}) {
  const admin = await flow.newAdmin();
  expectStatus(await call('put', '/admin/delivery/settings', admin.auth, { isActive: true, ...settings }), 200);
  for (const code of partners) expectStatus(await call('patch', '/admin/delivery/providers', admin.auth, { code, isEnabled: true }), 200);
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 50 });
  const customer = await flow.newCustomer();
  const address = await flow.addAddress(customer);
  await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, 2);
  const { order } = expectStatus(await flow.placeOrder(customer, { storeId: shop.store.id, fulfilmentMode: 'delivery', addressId: address.id }), 201);
  const base = `/merchant/stores/${shop.store.id}/orders/${order.id}`;
  expectStatus(await call('post', `${base}/accept`, shop.merchant, {}), 200);
  return { admin, shop, customer, order, base };
}

const request = (ctx) => call('post', `${ctx.base}/delivery`, ctx.shop.merchant, {});
const merchantView = async (ctx) => expectStatus(await call('get', `${ctx.base}/delivery`, ctx.shop.merchant), 200);
const orderStatus = async (ctx) => (await sql('select status from orders where id = $1', [ctx.order.id]))[0].status;
const offersFor = async (rider) => expectStatus(await call('get', '/rider/offers', rider.auth), 200).offers;
const webhook = (code, body) => {
  const raw = JSON.stringify(body);
  return call('post', `/delivery/webhooks/${code}`, null, undefined, {}).set('content-type', 'application/json').set('x-cpse-signature', sign(raw)).send(raw);
};

describe('turning it on', () => {
  it('is off until an admin switches it on; shops keep delivering themselves', async () => {
    const ctx = await setup({ settings: { isActive: false } });
    const res = await request(ctx);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DELIVERY_OFF');
    expect((await merchantView(ctx)).canRequest).toBe(false);
  });

  it('only for delivery orders that the shop has accepted', async () => {
    const ctx = await setup();
    await sql(`update orders set status = 'placed' where id = $1`, [ctx.order.id]);
    expect((await request(ctx)).status).toBe(409);
  });
});

describe('CPSE riders', () => {
  it('offers the nearest free rider; codes at pickup and drop move the order to completed', async () => {
    const ctx = await setup();
    const far = await newRider('Far Rider', { km: 4 });
    const near = await newRider('Near Rider', { km: 1 });

    const { delivery } = expectStatus(await request(ctx), 200);
    expect(delivery).toMatchObject({ status: 'searching', provider: 'own_fleet' });
    expect(await offersFor(far)).toHaveLength(0);
    const [offer] = await offersFor(near);
    expect(offer).toMatchObject({ payPaise: expect.any(Number), pickup: { name: 'Sharma Kirana' } });

    expectStatus(await call('post', `/rider/offers/${offer.id}/accept`, near.auth, {}), 200);
    const seen = (await merchantView(ctx)).delivery;
    expect(seen).toMatchObject({ status: 'assigned', rider: { name: 'Near Rider' } });
    expect(seen.pickupOtp).toMatch(/^\d{4}$/);

    const tracking = expectStatus(await call('get', `/orders/${ctx.order.id}/delivery`, ctx.customer.auth), 200).delivery;
    expect(tracking.rider).toMatchObject({ name: 'Near' });
    expect(tracking.rider.phone).toMatch(/^•+0001$/);
    expect(tracking.dropOtp).toMatch(/^\d{4}$/);
    expect(tracking).not.toHaveProperty('pickupOtp');

    const wrong = seen.pickupOtp === '0000' ? '1111' : '0000';
    const bad = await call('post', `/rider/deliveries/${seen.id}/picked-up`, near.auth, { otp: wrong });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('WRONG_OTP');

    expectStatus(await call('post', `/rider/deliveries/${seen.id}/picked-up`, near.auth, { otp: seen.pickupOtp }), 200);
    expect(await orderStatus(ctx)).toBe('out_for_delivery');

    expectStatus(await call('post', `/rider/deliveries/${seen.id}/delivered`, near.auth, { otp: tracking.dropOtp }), 200);
    expect(await orderStatus(ctx)).toBe('completed');
    const history = await sql(`select changed_by, to_status from order_status_history where order_id = $1 order by created_at`, [ctx.order.id]);
    expect(history.filter((h) => h.changed_by === 'delivery').map((h) => h.to_status)).toEqual(['preparing', 'out_for_delivery', 'completed']);

    const pay = expectStatus(await call('get', '/rider/earnings', near.auth), 200);
    expect(pay.summary.unpaidPaise).toBeGreaterThan(0);
    expect(pay.earnings).toHaveLength(1);
  });

  it('a declined or timed-out offer goes to the next rider', async () => {
    const ctx = await setup();
    const a = await newRider('Rider A', { km: 1 });
    const b = await newRider('Rider B', { km: 2 });
    const c = await newRider('Rider C', { km: 3 });
    expectStatus(await request(ctx), 200);

    const [offerA] = await offersFor(a);
    expectStatus(await call('post', `/rider/offers/${offerA.id}/reject`, a.auth, {}), 200);
    const [offerB] = await offersFor(b);
    expect(offerB).toBeDefined();

    await reconcile({ now: new Date(Date.now() + 5 * 60_000) });
    expect(await offersFor(b)).toHaveLength(0);
    expect(await offersFor(c)).toHaveLength(1);
    // B's offer expired: accepting it now is refused.
    expect((await call('post', `/rider/offers/${offerB.id}/accept`, b.auth, {})).body.error.code).toBe('OFFER_GONE');
  });

  it('a rider on a delivery gets no second one', async () => {
    const ctx = await setup();
    const rider = await newRider();
    expectStatus(await request(ctx), 200);
    const [offer] = await offersFor(rider);
    expectStatus(await call('post', `/rider/offers/${offer.id}/accept`, rider.auth, {}), 200);

    const other = await setup();
    const { delivery } = expectStatus(await request(other), 200);
    expect(delivery.status).toBe('failed'); // the only rider is busy and no partner is on
    expect(delivery.failureReason).toContain('No delivery partner is available');
  });

  it('asking twice never makes two requests', async () => {
    const ctx = await setup();
    await newRider();
    const [x, y] = await Promise.all([request(ctx), request(ctx)]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(await sql('select count(*)::int as n from delivery_requests')).toEqual([{ n: 1 }]);
  });

  it('the shop cannot mark it out for delivery while a rider has it', async () => {
    const ctx = await setup();
    await newRider();
    expectStatus(await request(ctx), 200);
    expectStatus(await call('post', `${ctx.base}/status`, ctx.shop.merchant, { status: 'preparing' }), 200);
    const res = await call('post', `${ctx.base}/status`, ctx.shop.merchant, { status: 'out_for_delivery' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DELIVERY_IN_PROGRESS');
  });

  it('too many wrong codes lock the delivery', async () => {
    const ctx = await setup();
    const rider = await newRider();
    expectStatus(await request(ctx), 200);
    const [offer] = await offersFor(rider);
    const { delivery } = expectStatus(await call('post', `/rider/offers/${offer.id}/accept`, rider.auth, {}), 200);
    const pickupOtp = (await merchantView(ctx)).delivery.pickupOtp;
    const wrong = pickupOtp === '0000' ? '1111' : '0000';
    for (let i = 0; i < 5; i += 1) await call('post', `/rider/deliveries/${delivery.id}/picked-up`, rider.auth, { otp: wrong });
    const locked = await call('post', `/rider/deliveries/${delivery.id}/picked-up`, rider.auth, { otp: pickupOtp });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('OTP_LOCKED');
  });
});

describe('partners', () => {
  it('no rider free: the partner is booked; signed webhooks move the order; duplicates and bad signatures change nothing', async () => {
    const ctx = await setup({ partners: ['rapido'] });
    const { delivery } = expectStatus(await request(ctx), 200);
    expect(delivery).toMatchObject({ provider: 'rapido', status: 'assigned', rider: { name: 'Rapido Captain (test)' } });

    const forged = await call('post', '/delivery/webhooks/rapido', null, { eventId: 'e0', reference: delivery.id, status: 'DELIVERED' }, { 'x-cpse-signature': 'nope' });
    expect(forged.status).toBe(401);
    expect(await orderStatus(ctx)).toBe('accepted');

    expectStatus(await webhook('rapido', { eventId: 'e1', reference: delivery.id, status: 'PICKED_UP' }), 200);
    expect(await orderStatus(ctx)).toBe('out_for_delivery');
    const again = expectStatus(await webhook('rapido', { eventId: 'e1', reference: delivery.id, status: 'PICKED_UP' }), 200);
    expect(again.duplicate).toBe(true);
    expectStatus(await webhook('rapido', { eventId: 'e2', reference: delivery.id, status: 'DELIVERED' }), 200);
    expect(await orderStatus(ctx)).toBe('completed');
    // A late, out-of-order event never moves it back.
    expectStatus(await webhook('rapido', { eventId: 'e3', reference: delivery.id, status: 'PICKED_UP' }), 200);
    expect((await merchantView(ctx)).delivery.status).toBe('delivered');
  });

  it('nobody accepts in time: falls back to the cheapest partner', async () => {
    const ctx = await setup({ partners: ['rapido', 'uber_direct'], settings: { maxOfferAttempts: 1 } });
    await newRider();
    expectStatus(await request(ctx), 200);
    await reconcile({ now: new Date(Date.now() + 5 * 60_000) });
    const { delivery } = await merchantView(ctx);
    expect(delivery).toMatchObject({ provider: 'rapido', status: 'assigned' }); // rapido is cheaper over ~1.5 km
  });

  it('a lost booking answer is found by reconciliation, never booked twice or elsewhere', async () => {
    const ctx = await setup({ partners: ['rapido', 'uber_direct'] });
    __mocks.rapido.__setMode('timeout');
    const { delivery } = expectStatus(await request(ctx), 200);
    expect(delivery).toMatchObject({ status: 'requested', provider: 'rapido', bookingRef: null });

    __mocks.rapido.__setMode('normal');
    // While the first booking call may still be waiting for its answer, nothing is looked up or booked.
    const early = await reconcile({ now: new Date(Date.now() + 5_000) });
    expect(early.bookingsFound + early.rebooked).toBe(0);
    const summary = await reconcile({ now: new Date(Date.now() + 2 * 60_000) });
    expect(summary.bookingsFound).toBe(1);
    const after = (await merchantView(ctx)).delivery;
    expect(after).toMatchObject({ status: 'assigned', provider: 'rapido' });
    expect(after.bookingRef).toMatch(/^RAPIDO-/);
    expect(__mocks.uber_direct.__booking(delivery.id)).toBeNull();
  });

  it('a partner that cannot dedupe a booking is never booked twice: looked up until the grace period, then failed', async () => {
    const ctx = await setup({ partners: ['rapido'] });
    __mocks.rapido.__setMode('timeout');
    expectStatus(await request(ctx), 200);
    // The partner's lookup by our reference finds nothing.
    const statusSpy = vi.spyOn(__mocks.rapido, 'status').mockResolvedValue({ found: false });
    const bookSpy = vi.spyOn(__mocks.rapido, 'book');
    __mocks.rapido.rebookSafe = false;
    try {
      for (const minutes of [2, 5, 10]) {
        const run = await reconcile({ now: new Date(Date.now() + minutes * 60_000) });
        expect(run.rebooked).toBe(0);
      }
      expect(bookSpy).not.toHaveBeenCalled();
      expect((await merchantView(ctx)).delivery.status).toBe('requested');
      const late = await reconcile({ now: new Date(Date.now() + 16 * 60_000) });
      expect(late.failed).toBe(1);
      expect((await merchantView(ctx)).delivery.status).toBe('failed');
    } finally {
      delete __mocks.rapido.rebookSafe;
      statusSpy.mockRestore();
      bookSpy.mockRestore();
    }
  });

  it('nothing available: fails with a reason, and the shop can ask again later', async () => {
    const ctx = await setup({ partners: ['rapido'] });
    __mocks.rapido.__setMode('unserviceable');
    expect(expectStatus(await request(ctx), 200).delivery.status).toBe('failed');
    __mocks.rapido.__setMode('normal');
    expect(expectStatus(await request(ctx), 200).delivery.status).toBe('assigned');
    expect(await sql('select status from delivery_requests order by created_at')).toEqual([{ status: 'failed' }, { status: 'assigned' }]);
  });

  it('a cancelled order calls off the partner booking', async () => {
    const ctx = await setup({ partners: ['rapido'] });
    const { delivery } = expectStatus(await request(ctx), 200);
    expectStatus(await call('post', `${ctx.base}/cancel`, ctx.shop.merchant, { reason: 'Customer called to cancel' }), 200);
    expect((await merchantView(ctx)).delivery.status).toBe('cancelled');
    expect(__mocks.rapido.__booking(delivery.id).providerStatus).toBe('CANCELLED');
  });
});

describe('cancelling a delivery', () => {
  it('a booking still waiting for its answer cannot be closed by the shop; once old, the partner is asked by our reference', async () => {
    const ctx = await setup({ partners: ['rapido'] });
    __mocks.rapido.__setMode('timeout');
    const { delivery } = expectStatus(await request(ctx), 200);
    __mocks.rapido.__setMode('normal');

    const early = await call('post', `${ctx.base}/delivery/cancel`, ctx.shop.merchant, { reason: 'Customer will collect' });
    expect(early.status).toBe(503);
    expect(early.body.error.code).toBe('PARTNER_UNREACHABLE');
    expect((await merchantView(ctx)).delivery.status).toBe('requested');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 2 * 60_000);
      expectStatus(await call('post', `${ctx.base}/delivery/cancel`, ctx.shop.merchant, { reason: 'Customer will collect' }), 200);
    } finally {
      vi.useRealTimers();
    }
    expect((await merchantView(ctx)).delivery.status).toBe('cancelled');
    expect(__mocks.rapido.__booking(delivery.id).providerStatus).toBe('CANCELLED');
  });

  it('a booking answer that arrives after the delivery was closed is called off and remembered', async () => {
    const ctx = await setup({ partners: ['rapido'] });
    __mocks.rapido.__setMode('timeout');
    const { delivery } = expectStatus(await request(ctx), 200);
    __mocks.rapido.__setMode('normal');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 2 * 60_000);
      expectStatus(await call('post', `${ctx.base}/delivery/cancel`, ctx.shop.merchant, { reason: 'Customer will collect' }), 200);
    } finally {
      vi.useRealTimers();
    }

    const cancelSpy = vi.spyOn(__mocks.rapido, 'cancel').mockResolvedValueOnce({ cancelled: true });
    const parseSpy = vi.spyOn(__mocks.rapido, 'parseWebhook').mockReturnValueOnce({
      eventId: 'late-1', reference: delivery.id, bookingRef: 'RAPIDO-LATE', providerStatus: 'ALLOTTED', status: 'assigned', rider: null,
    });
    try {
      expectStatus(await webhook('rapido', { eventId: 'late-1', reference: delivery.id, status: 'ALLOTTED' }), 200);
      expect(cancelSpy).toHaveBeenCalledWith(expect.objectContaining({ reference: delivery.id, bookingRef: 'RAPIDO-LATE' }));
    } finally {
      cancelSpy.mockRestore();
      parseSpy.mockRestore();
    }
    expect(await sql('select status, booking_ref from delivery_requests where id = $1', [delivery.id]))
      .toEqual([{ status: 'cancelled', booking_ref: 'RAPIDO-LATE' }]);
  });

  it('a second booking for one delivery is called off; the first is kept', async () => {
    const ctx = await setup({ partners: ['rapido'] });
    const { delivery } = expectStatus(await request(ctx), 200);
    const first = (await merchantView(ctx)).delivery.bookingRef;
    expect(first).toMatch(/^RAPIDO-/);

    const cancelSpy = vi.spyOn(__mocks.rapido, 'cancel').mockResolvedValueOnce({ cancelled: true });
    const parseSpy = vi.spyOn(__mocks.rapido, 'parseWebhook').mockReturnValueOnce({
      eventId: 'dup-1', reference: delivery.id, bookingRef: 'RAPIDO-SECOND', providerStatus: 'PICKED_UP', status: 'picked_up', rider: null,
    });
    try {
      expectStatus(await webhook('rapido', { eventId: 'dup-1', reference: delivery.id, status: 'PICKED_UP' }), 200);
      expect(cancelSpy).toHaveBeenCalledWith(expect.objectContaining({ bookingRef: 'RAPIDO-SECOND' }));
    } finally {
      cancelSpy.mockRestore();
      parseSpy.mockRestore();
    }
    const after = (await merchantView(ctx)).delivery;
    expect(after).toMatchObject({ status: 'assigned', bookingRef: first });
  });

  it('no answer from the partner is not a cancellation: it stays open, and no second courier is booked', async () => {
    const ctx = await setup({ partners: ['rapido', 'uber_direct'] });
    const { delivery } = expectStatus(await request(ctx), 200);
    __mocks[delivery.provider].__setMode('down');
    const refused = await call('post', `${ctx.base}/delivery/cancel`, ctx.shop.merchant, { reason: 'Customer will collect' });
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe('PARTNER_UNREACHABLE');
    expect((await merchantView(ctx)).delivery.status).toBe('assigned');
    expect((await merchantView(ctx)).canRequest).toBe(false);

    // The order itself can still be cancelled; the job calls the courier off once the partner answers.
    expectStatus(await call('post', `${ctx.base}/cancel`, ctx.shop.merchant, { reason: 'Customer called to cancel' }), 200);
    expect((await merchantView(ctx)).delivery.status).toBe('assigned');
    __mocks[delivery.provider].__setMode('normal');
    await reconcile({ now: new Date(Date.now() + 60_000) });
    expect((await merchantView(ctx)).delivery.status).toBe('cancelled');
    expect(__mocks[delivery.provider].__booking(delivery.id).providerStatus).toBe('CANCELLED');
  });

  it('the shop can cancel before pickup; the rider who accepted is paid for the trip', async () => {
    const ctx = await setup();
    const rider = await newRider();
    expectStatus(await request(ctx), 200);
    const [offer] = await offersFor(rider);
    expectStatus(await call('post', `/rider/offers/${offer.id}/accept`, rider.auth, {}), 200);
    const { delivery } = expectStatus(await call('post', `${ctx.base}/delivery/cancel`, ctx.shop.merchant, { reason: 'Customer will collect' }), 200);
    expect(delivery.status).toBe('cancelled');
    expect(await sql(`select kind from rider_earnings`)).toEqual([{ kind: 'cancellation' }]);
    expect((await merchantView(ctx)).canRequest).toBe(true);
  });
});

describe('rider accounts', () => {
  it('apply, upload documents, get approved by an admin, go online; payouts settle earnings', async () => {
    const admin = await flow.newAdmin();
    const person = await flow.newCustomer('Sunil Yadav');
    expectStatus(await call('post', '/rider/auth/apply', person.auth, { fullName: 'Sunil Yadav', phone: '9811111111', vehicleType: 'motorbike' }), 201);
    const blocked = await call('post', '/rider/availability', person.auth, { online: true, lat: 30.9, lng: 75.85 });
    expect(blocked.status).toBe(403);

    const early = await call('post', `/admin/riders/${person.id}/approve`, admin.auth, {});
    expect(early.status).toBe(409);
    expect(early.body.error.message).toContain('Documents still missing');

    for (const doc of ['id_proof', 'driving_licence', 'vehicle_rc', 'photo']) {
      const upload = await call('post', `/rider/me/documents/${doc}`, person.auth).attach('file', await flow.samplePhoto(), 'doc.png');
      expect(upload.status).toBe(201);
    }
    const detail = expectStatus(await call('post', `/admin/riders/${person.id}/approve`, admin.auth, {}), 200);
    expect(detail.rider.status).toBe('approved');
    const url = expectStatus(await call('get', `/admin/riders/${person.id}/documents/${detail.documents[0].id}/url`, admin.auth), 200);
    expect(url.url).toContain('/kyc/riders/');
    expectStatus(await call('post', '/rider/availability', person.auth, { online: true, lat: 30.91, lng: 75.85 }), 200);

    const nothing = await call('post', `/admin/riders/${person.id}/payouts`, admin.auth, { reference: 'UPI-123' });
    expect(nothing.status).toBe(409);
  });

  it('a shop account cannot sign in as a rider; support cannot change delivery rules', async () => {
    const shop = await flow.openShop();
    expect((await call('get', '/rider/me', shop.merchant)).body.error.code).toBe('SHOP_ACCOUNT');
    const support = await flow.newAdmin({ fullName: 'Support' });
    await sql(`update platform_admins set role = 'support' where id = $1`, [support.id]);
    expect((await call('get', '/admin/delivery/summary', support.auth)).status).toBe(200);
    expect((await call('put', '/admin/delivery/settings', support.auth, { isActive: true })).status).toBe(403);
  });

  it('payouts cover exactly the unpaid earnings', async () => {
    const ctx = await setup();
    const rider = await newRider();
    expectStatus(await request(ctx), 200);
    const [offer] = await offersFor(rider);
    const { delivery } = expectStatus(await call('post', `/rider/offers/${offer.id}/accept`, rider.auth, {}), 200);
    const view = await merchantView(ctx);
    const tracking = expectStatus(await call('get', `/orders/${ctx.order.id}/delivery`, ctx.customer.auth), 200).delivery;
    expectStatus(await call('post', `/rider/deliveries/${delivery.id}/picked-up`, rider.auth, { otp: view.delivery.pickupOtp }), 200);
    expectStatus(await call('post', `/rider/deliveries/${delivery.id}/delivered`, rider.auth, { otp: tracking.dropOtp }), 200);

    const owed = expectStatus(await call('get', '/rider/earnings', rider.auth), 200).summary.unpaidPaise;
    const paid = expectStatus(await call('post', `/admin/riders/${rider.id}/payouts`, ctx.admin.auth, { reference: 'UPI-REF-1' }), 201);
    expect(paid.earnings.payouts[0]).toMatchObject({ amountPaise: owed, earningsCount: 1, reference: 'UPI-REF-1' });
    expect(expectStatus(await call('get', '/rider/earnings', rider.auth), 200).summary).toMatchObject({ unpaidPaise: 0, paidPaise: owed });
    expect((await call('post', `/admin/riders/${rider.id}/payouts`, ctx.admin.auth, { reference: 'again' })).status).toBe(409);
  });
});

describe('proof-of-delivery photo (migration 0058)', () => {
  /** A CPSE rider has the parcel and stands at the door. */
  async function atTheDoor(settings = {}) {
    const ctx = await setup({ settings });
    const rider = await newRider('Door Rider', { km: 1 });
    expectStatus(await request(ctx), 200);
    const [offer] = await offersFor(rider);
    expectStatus(await call('post', `/rider/offers/${offer.id}/accept`, rider.auth, {}), 200);
    const seen = (await merchantView(ctx)).delivery;
    expectStatus(await call('post', `/rider/deliveries/${seen.id}/picked-up`, rider.auth, { otp: seen.pickupOtp }), 200);
    const tracking = expectStatus(await call('get', `/orders/${ctx.order.id}/delivery`, ctx.customer.auth), 200).delivery;
    return { ...ctx, rider, deliveryId: seen.id, dropOtp: tracking.dropOtp };
  }
  const uploadPhoto = async (ctx, buffer, name = 'door.png') =>
    call('post', `/rider/deliveries/${ctx.deliveryId}/proof-photo`, ctx.rider.auth).attach('file', buffer ?? (await flow.samplePhoto()), name);

  it('when required: no code without a photo; a retake replaces it; shop, customer and admin can open it', async () => {
    const ctx = await atTheDoor({ proofPhotoRequired: true });
    const rider = expectStatus(await call('get', `/rider/deliveries/${ctx.deliveryId}`, ctx.rider.auth), 200);
    expect(rider.delivery ?? rider).toMatchObject({ proofPhotoRequired: true, proofPhoto: null });

    const early = await call('post', `/rider/deliveries/${ctx.deliveryId}/delivered`, ctx.rider.auth, { otp: ctx.dropOtp });
    expect(early.status).toBe(422);
    expect(early.body.error.code).toBe('PROOF_PHOTO_REQUIRED');
    // A missing photo never uses up a code attempt.
    expect((await sql('select otp_failures from delivery_requests where id = $1', [ctx.deliveryId]))[0].otp_failures).toBe(0);

    const first = expectStatus(await uploadPhoto(ctx), 201).delivery;
    expect(first.proofPhoto).toEqual({ takenAt: expect.any(String) });
    const [{ proof_photo_path: firstPath }] = await sql('select proof_photo_path from delivery_requests where id = $1', [ctx.deliveryId]);
    expect(firstPath).toMatch(new RegExp(`^deliveries/${ctx.deliveryId}/[0-9a-f-]+\\.webp$`));

    expectStatus(await uploadPhoto(ctx), 201);
    const [{ proof_photo_path: secondPath, proof_photo_mime: mime }] = await sql('select proof_photo_path, proof_photo_mime from delivery_requests where id = $1', [ctx.deliveryId]);
    expect(secondPath).not.toBe(firstPath);
    expect(mime).toBe('image/webp');
    const { storage } = await import('../helpers/pgSupabase.js');
    expect(storage.has(`kyc/${firstPath}`)).toBe(false);
    expect(storage.has(`kyc/${secondPath}`)).toBe(true);

    expectStatus(await call('post', `/rider/deliveries/${ctx.deliveryId}/delivered`, ctx.rider.auth, { otp: ctx.dropOtp }), 200);
    expect(await orderStatus(ctx)).toBe('completed');

    const forShop = expectStatus(await call('get', `${ctx.base}/delivery/proof-photo`, ctx.shop.merchant), 200);
    const forCustomer = expectStatus(await call('get', `/orders/${ctx.order.id}/delivery/proof-photo`, ctx.customer.auth), 200);
    const forAdmin = expectStatus(await call('get', `/admin/delivery/requests/${ctx.deliveryId}/proof-photo`, ctx.admin.auth), 200);
    for (const link of [forShop, forCustomer, forAdmin]) {
      expect(link).toMatchObject({ url: expect.stringContaining(`/kyc/deliveries/${ctx.deliveryId}/`), expiresInSeconds: expect.any(Number) });
    }
    expect((await merchantView(ctx)).delivery.proofPhoto).toEqual({ takenAt: expect.any(String) });
  });

  it("nobody else can open it: another customer, another shop", async () => {
    const ctx = await atTheDoor();
    expectStatus(await uploadPhoto(ctx), 201);

    const stranger = await flow.newCustomer('Someone Else');
    const asStranger = await call('get', `/orders/${ctx.order.id}/delivery/proof-photo`, stranger.auth);
    expect(asStranger.status).toBe(404);

    const otherShop = await flow.openShop({ name: 'Gupta Stores' });
    const asOtherShop = await call('get', `/merchant/stores/${otherShop.store.id}/orders/${ctx.order.id}/delivery/proof-photo`, otherShop.merchant);
    expect(asOtherShop.status).toBe(404);
    const otherShopsOwnStore = await call('get', `/merchant/stores/${ctx.shop.store.id}/orders/${ctx.order.id}/delivery/proof-photo`, otherShop.merchant);
    expect(otherShopsOwnStore.status).toBe(404);

    const otherRider = await newRider('Other Rider', { km: 2 });
    const asOtherRider = await call('post', `/rider/deliveries/${ctx.deliveryId}/proof-photo`, otherRider.auth).attach('file', await flow.samplePhoto(), 'x.png');
    expect(asOtherRider.status).toBe(404);
  });

  it('only a photo, only at the door', async () => {
    const ctx = await atTheDoor();
    const pdf = await uploadPhoto(ctx, flow.SAMPLE_PDF, 'doc.pdf');
    expect(pdf.status).toBe(422);
    expect(pdf.body.error.code).toBe('PHOTO_INVALID');

    expectStatus(await call('post', `/rider/deliveries/${ctx.deliveryId}/delivered`, ctx.rider.auth, { otp: ctx.dropOtp }), 200);
    const late = await uploadPhoto(ctx);
    expect(late.status).toBe(409);
  });

  it('when not required: delivering without a photo still works, and there is nothing to open', async () => {
    const ctx = await atTheDoor();
    expectStatus(await call('post', `/rider/deliveries/${ctx.deliveryId}/delivered`, ctx.rider.auth, { otp: ctx.dropOtp }), 200);
    const none = await call('get', `${ctx.base}/delivery/proof-photo`, ctx.shop.merchant);
    expect(none.status).toBe(404);
  });

  it('the database refuses a CPSE delivery finished without a photo while one is required', async () => {
    const ctx = await atTheDoor({ proofPhotoRequired: true });
    await expect(sql(`update delivery_requests set status = 'delivered', delivered_at = now() where id = $1`, [ctx.deliveryId]))
      .rejects.toThrow(/photo is required/);
  });

  it('the setting is logged when an admin changes it', async () => {
    const admin = await flow.newAdmin();
    const saved = expectStatus(await call('put', '/admin/delivery/settings', admin.auth, { proofPhotoRequired: true }), 200);
    expect(saved.settings.proofPhotoRequired).toBe(true);
    const [log] = await sql(`select details from admin_actions where action = 'delivery_settings_changed' order by created_at desc limit 1`);
    expect(log.details).toMatchObject({ proofPhotoRequired: { from: false, to: true } });
  });
});

describe('proof-of-delivery photo is evidence once finished (migration 0058)', () => {
  it('the database refuses changing or clearing the photo of a finished delivery', async () => {
    const ctx = await setup();
    const rider = await newRider('Evidence Rider', { km: 1 });
    expectStatus(await request(ctx), 200);
    const [offer] = await offersFor(rider);
    expectStatus(await call('post', `/rider/offers/${offer.id}/accept`, rider.auth, {}), 200);
    const seen = (await merchantView(ctx)).delivery;
    expectStatus(await call('post', `/rider/deliveries/${seen.id}/picked-up`, rider.auth, { otp: seen.pickupOtp }), 200);
    const tracking = expectStatus(await call('get', `/orders/${ctx.order.id}/delivery`, ctx.customer.auth), 200).delivery;
    expectStatus(await call('post', `/rider/deliveries/${seen.id}/proof-photo`, rider.auth).attach('file', await flow.samplePhoto(), 'door.png'), 201);
    expectStatus(await call('post', `/rider/deliveries/${seen.id}/delivered`, rider.auth, { otp: tracking.dropOtp }), 200);

    await expect(sql(`update delivery_requests set proof_photo_path = null, proof_photo_at = null, proof_photo_mime = null,
      proof_photo_bytes = null, proof_photo_sha256 = null where id = $1`, [seen.id])).rejects.toThrow(/cannot be changed/);
    await expect(sql(`update delivery_requests set proof_photo_at = now() - interval '1 day' where id = $1`, [seen.id])).rejects.toThrow(/cannot be changed/);
  });

  it("a photo path outside the delivery's own folder is refused", async () => {
    const ctx = await setup();
    const rider = await newRider('Path Rider', { km: 1 });
    expectStatus(await request(ctx), 200);
    const [offer] = await offersFor(rider);
    expectStatus(await call('post', `/rider/offers/${offer.id}/accept`, rider.auth, {}), 200);
    const seen = (await merchantView(ctx)).delivery;
    await expect(sql(`update delivery_requests set proof_photo_path = 'deliveries/00000000-0000-4000-8000-000000000000/x.webp',
      proof_photo_mime = 'image/webp', proof_photo_bytes = 10, proof_photo_sha256 = repeat('a', 64), proof_photo_at = now() where id = $1`, [seen.id]))
      .rejects.toThrow(/delivery_requests_proof_photo/);
  });
});
