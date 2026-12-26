/**
 * The Razorpay provider (item M6), against real Postgres and a stand-in for
 * Razorpay's API built from its public documentation. This proves OUR side:
 * signatures, one charge per payment, one refund per refund, repeats and
 * out-of-order events. It does not prove Razorpay's side; that needs test keys.
 */
import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const { env, loadEnv } = await import('../../src/config/env.js');
const { supabaseAdmin } = await import('../../src/lib/supabase.js');
const { reconcilePayments } = await import('../../src/modules/payments/payment.service.js');
const { reconcileRefunds } = await import('../../src/modules/refunds/refund.service.js');
const { sign: mockSign } = await import('../../src/modules/payments/mock.provider.js');
const { api, url } = await import('../helpers/app.js');
const flow = await import('./flow.js');
const { call, expectStatus } = flow;

const SECRET = 'test-key-secret';
const HOOK_SECRET = 'test-webhook-secret-1234';
const before = { ...env };
const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

/** Razorpay, as documented. `loseAnswer` makes the next matching call work but never answer. */
let rzp;
function fakeRazorpay() {
  const state = { orders: [], payments: [], refunds: [], calls: [], loseAnswer: null, down: false, refundStatus: 'pending' };
  const id = (prefix) => `${prefix}_${crypto.randomBytes(7).toString('hex')}`;
  const bad = (description) => [400, { error: { code: 'BAD_REQUEST_ERROR', description } }];
  function route(method, path, query, body, headers) {
    let m;
    if (method === 'POST' && path === '/orders') {
      if (state.orders.some((o) => o.receipt === body.receipt)) return bad('Duplicate request. This request has already been processed.');
      const order = { id: id('order'), amount: body.amount, currency: body.currency, receipt: body.receipt, status: 'created' };
      state.orders.push(order);
      return [200, order];
    }
    if (method === 'GET' && path === '/orders') return [200, { items: state.orders.filter((o) => o.receipt === query.get('receipt')) }];
    if ((m = /^\/orders\/(\w+)\/payments$/.exec(path))) return [200, { items: state.payments.filter((p) => p.order_id === m[1]) }];
    if ((m = /^\/payments\/(\w+)\/capture$/.exec(path))) {
      const p = state.payments.find((x) => x.id === m[1]);
      if (p.status !== 'authorized') return bad('Payment is not in authorized state');
      p.status = 'captured';
      return [200, p];
    }
    if ((m = /^\/payments\/(\w+)\/refunds$/.exec(path))) return [200, { items: state.refunds.filter((r) => r.payment_id === m[1]) }];
    if ((m = /^\/payments\/(\w+)\/refund$/.exec(path))) {
      const p = state.payments.find((x) => x.id === m[1]);
      const again = state.refunds.find((r) => r.key === headers['x-refund-idempotency']);
      if (again) return [200, again];
      const out = state.refunds.filter((r) => r.payment_id === p.id && r.status !== 'failed').reduce((sum, r) => sum + r.amount, 0);
      if (out + body.amount > p.amount) return bad('The total refund amount is greater than the refund payment amount');
      const refund = { id: id('rfnd'), payment_id: p.id, amount: body.amount, notes: body.notes, status: state.refundStatus, key: headers['x-refund-idempotency'] };
      state.refunds.push(refund);
      return [200, refund];
    }
    if ((m = /^\/refunds\/(\w+)$/.exec(path))) return [200, state.refunds.find((r) => r.id === m[1])];
    throw new Error(`Unexpected Razorpay call ${method} ${path}`);
  }
  state.fetch = async (target, init) => {
    const u = new URL(target);
    expect(u.origin).toBe('https://api.razorpay.com');
    expect(init.headers.authorization).toBe(`Basic ${Buffer.from(`rzp_test_abc:${SECRET}`).toString('base64')}`);
    const path = u.pathname.replace('/v1', '');
    state.calls.push(`${init.method} ${path}`);
    if (state.down) throw new Error('connection refused');
    const [status, json] = route(init.method, path, u.searchParams, init.body ? JSON.parse(init.body) : null, init.headers);
    if (state.loseAnswer?.test(`${init.method} ${path}`)) {
      state.loseAnswer = null;
      throw new Error('socket hang up');
    }
    return new Response(JSON.stringify(json), { status });
  };
  /** The customer pays (or fails to) in Checkout. */
  state.pay = (orderId, status = 'captured', extra = {}) => {
    const order = state.orders.find((o) => o.id === orderId);
    const payment = {
      id: id('pay'), order_id: orderId, amount: order.amount, currency: 'INR', status, method: 'upi', vpa: 'asha@upi', email: 'asha@example.com', contact: '+919800000000',
      error_description: status === 'failed' ? 'Payment was declined by the bank.' : null, captured: status === 'captured', created_at: Date.now() + state.payments.length, ...extra,
    };
    state.payments.push(payment);
    return payment;
  };
  return state;
}

beforeEach(async () => {
  await resetDatabase();
  rzp = fakeRazorpay();
  vi.stubGlobal('fetch', rzp.fetch);
  Object.assign(env, { PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: HOOK_SECRET });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ['PAYMENT_PROVIDER', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET']) env[key] = before[key];
});

let eventNo = 0;
function hook(event, payload, { eventId, signature } = {}) {
  eventNo += 1;
  const raw = JSON.stringify({ entity: 'event', event, payload });
  return api().post(url('/payments/webhook/razorpay')).set('Content-Type', 'application/json')
    .set('X-Razorpay-Signature', signature ?? hmac(HOOK_SECRET, raw)).set('x-razorpay-event-id', eventId ?? `evt_${eventNo}`).send(raw);
}
const paymentHook = (payment, event = 'payment.captured', options) => hook(event, { payment: { entity: payment } }, options);
const refundHook = (refund, event = 'refund.processed', options) => hook(event, { refund: { entity: refund } }, options);

/** An online order waiting for payment, with Checkout opened. */
async function waitingOrder() {
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 10 });
  const customer = await flow.newCustomer();
  await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, 2);
  const { order } = expectStatus(await flow.placeOrder(customer, { storeId: shop.store.id, paymentMethod: 'online' }), 201);
  const opened = await call('post', `/payments/${order.id}/initiate`, customer.auth);
  return { shop, customer, order, opened, ref: opened.body.data?.clientPayload.providerRef };
}
const verify = (ctx, body = {}) => call('post', `/payments/${ctx.order.id}/verify`, ctx.customer.auth, body);
const confirm = (ctx, payment) => verify(ctx, { razorpayPaymentId: payment.id, razorpaySignature: hmac(SECRET, `${ctx.ref}|${payment.id}`) });
const cancel = (ctx) => call('post', `/orders/${ctx.order.id}/cancel`, ctx.customer.auth, {});
const orderRow = async (ctx) => (await sql('select status, payment_status from orders where id = $1', [ctx.order.id]))[0];
const count = async (type) => (await sql('select count(*)::int as n from notifications where type::text = $1', [type]))[0].n;

describe('starting a payment', () => {
  it('opens one Razorpay order for the server’s own amount, and gives the browser no secret', async () => {
    const ctx = await waitingOrder();
    const { clientPayload } = expectStatus(ctx.opened, 200);
    expect(clientPayload).toMatchObject({ provider: 'razorpay', keyId: 'rzp_test_abc', amountPaise: ctx.order.totals?.totalPaise ?? ctx.order.totalPaise, currency: 'INR' });
    expect(JSON.stringify(ctx.opened.body)).not.toContain(SECRET);
    const again = expectStatus(await call('post', `/payments/${ctx.order.id}/initiate`, ctx.customer.auth), 200);
    expect(again.clientPayload.providerRef).toBe(ctx.ref);
    expect(rzp.orders).toHaveLength(1);
  });

  it('finds the order again when Razorpay’s answer was lost, instead of making a second', async () => {
    rzp.loseAnswer = /POST \/orders/;
    const ctx = await waitingOrder();
    expect(ctx.opened.status).toBe(503);
    const again = expectStatus(await call('post', `/payments/${ctx.order.id}/initiate`, ctx.customer.auth), 200);
    expect(rzp.orders).toHaveLength(1);
    expect(again.clientPayload.providerRef).toBe(rzp.orders[0].id);
  });
});

describe('confirming a payment', () => {
  it('needs the right signature AND Razorpay’s own word', async () => {
    const ctx = await waitingOrder();
    const payment = rzp.pay(ctx.ref, 'created');
    expect((await verify(ctx, { razorpayPaymentId: payment.id, razorpaySignature: 'a'.repeat(64) })).status).toBe(400);
    expect((await verify(ctx, { razorpayPaymentId: payment.id })).status).toBe(400);
    // Signed, but not paid; and the mock's "outcome" means nothing here.
    expectStatus(await confirm(ctx, payment), 200);
    expectStatus(await verify(ctx, { outcome: 'success' }), 200);
    expect(await orderRow(ctx)).toEqual({ status: 'pending_payment', payment_status: 'pending' });

    payment.status = 'captured';
    expect(expectStatus(await confirm(ctx, payment), 200).order).toMatchObject({ status: 'placed', paymentStatus: 'paid' });
  });

  it('takes an authorised payment, and refuses one for another amount', async () => {
    const ctx = await waitingOrder();
    rzp.pay(ctx.ref, 'captured', { amount: 100 });
    expectStatus(await verify(ctx), 200);
    expect((await orderRow(ctx)).status).toBe('pending_payment');
    const other = await waitingOrder();
    rzp.pay(other.ref, 'authorized');
    expectStatus(await verify(other), 200);
    expect((await orderRow(other)).status).toBe('placed');
  });

  it('a failed try can be followed by a good one, and is announced once', async () => {
    const ctx = await waitingOrder();
    rzp.pay(ctx.ref, 'failed');
    expectStatus(await verify(ctx), 200);
    expectStatus(await verify(ctx), 200);
    expect(await orderRow(ctx)).toEqual({ status: 'pending_payment', payment_status: 'failed' });
    expect(await count('payment_failed')).toBe(1);
    const good = rzp.pay(ctx.ref);
    expectStatus(await paymentHook(good), 200);
    expect(await orderRow(ctx)).toEqual({ status: 'placed', payment_status: 'paid' });
  });

  it('keeps no UPI handle, email or phone', async () => {
    const ctx = await waitingOrder();
    expectStatus(await paymentHook(rzp.pay(ctx.ref)), 200);
    const kept = JSON.stringify([await sql('select raw_payload from payments'), await sql('select * from payment_webhook_events')]);
    expect(kept).not.toMatch(/asha|9800000000/);
  });

  it('Razorpay not answering: the order waits, nothing is guessed', async () => {
    const ctx = await waitingOrder();
    rzp.down = true;
    expect((await verify(ctx)).status).toBe(503);
    expect((await orderRow(ctx)).status).toBe('pending_payment');
  });
});

describe('webhooks', () => {
  it('refuses a missing or wrong signature, and one made with the API secret', async () => {
    const ctx = await waitingOrder();
    const payment = rzp.pay(ctx.ref);
    expect((await paymentHook(payment, 'payment.captured', { signature: 'b'.repeat(64) })).status).toBe(401);
    const raw = JSON.stringify({ event: 'payment.captured', payload: {} });
    expect((await hook('payment.captured', {}, { signature: hmac(SECRET, raw) })).status).toBe(401);
    expect((await orderRow(ctx)).status).toBe('pending_payment');
    expect(await sql('select 1 from payment_webhook_events')).toEqual([]);
  });

  it('acts once however often and in whatever order events come', async () => {
    const ctx = await waitingOrder();
    const payment = rzp.pay(ctx.ref);
    const first = expectStatus(await paymentHook(payment, 'payment.captured', { eventId: 'evt_same' }), 200);
    expect(first).toMatchObject({ applied: true, status: 'paid' });
    expect(expectStatus(await paymentHook(payment, 'payment.captured', { eventId: 'evt_same' }), 200)).toEqual({ applied: false, reason: 'DUPLICATE_EVENT' });
    expect(expectStatus(await paymentHook(payment, 'order.paid'), 200).reason).toBe('ALREADY_SETTLED');
    // An earlier failure arriving late does not undo the payment.
    expect(expectStatus(await paymentHook({ ...payment, status: 'failed' }, 'payment.failed'), 200).applied).toBe(false);
    expect(await orderRow(ctx)).toEqual({ status: 'placed', payment_status: 'paid' });
    expect(await count('payment_succeeded')).toBe(1);
  });

  it('browser and webhook at the same moment: one confirmation', async () => {
    const ctx = await waitingOrder();
    const payment = rzp.pay(ctx.ref);
    const both = await Promise.all([confirm(ctx, payment), paymentHook(payment), paymentHook(payment, 'order.paid')]);
    expect(both.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await orderRow(ctx)).toEqual({ status: 'placed', payment_status: 'paid' });
    expect(await count('payment_succeeded')).toBe(1);
    expect((await sql(`select count(*)::int as n from order_status_history where order_id = $1 and to_status = 'placed' and from_status = 'pending_payment'`, [ctx.order.id]))[0].n).toBe(1);
  });

  it('an event whose handling failed is handled again when it is retried', async () => {
    const ctx = await waitingOrder();
    const payment = rzp.pay(ctx.ref);
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    // The payment is written, then the server cannot read its orders.
    const spy = vi.spyOn(supabaseAdmin, 'from').mockImplementation((table) => {
      if (table === 'orders') {
        const real = from(table);
        return { select: real.select.bind(real), update: () => { throw new Error('database went away'); } };
      }
      return from(table);
    });
    expect((await paymentHook(payment, 'payment.captured', { eventId: 'evt_retry' })).status).toBe(500);
    spy.mockRestore();
    expect((await orderRow(ctx)).status).toBe('pending_payment');
    expectStatus(await paymentHook(payment, 'payment.captured', { eventId: 'evt_retry' }), 200);
    expect(await orderRow(ctx)).toEqual({ status: 'placed', payment_status: 'paid' });
  });

  it('ignores a wrong amount, an unknown order and events it does not use', async () => {
    const ctx = await waitingOrder();
    const payment = rzp.pay(ctx.ref);
    expect(expectStatus(await paymentHook({ ...payment, amount: 100 }), 200).reason).toBe('AMOUNT_MISMATCH');
    expect(expectStatus(await paymentHook({ ...payment, order_id: 'order_other' }), 200).reason).toBe('UNKNOWN_REFERENCE');
    expect(expectStatus(await hook('payment.authorized', { payment: { entity: payment } }), 200).reason).toBe('NOT_USED');
    expect((await orderRow(ctx)).status).toBe('pending_payment');
  });

  it('works before 0066 is applied', async () => {
    const ctx = await waitingOrder();
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    const spy = vi.spyOn(supabaseAdmin, 'from').mockImplementation((table) => (table === 'payment_webhook_events'
      ? { insert: () => ({ select: () => ({ maybeSingle: async () => ({ data: null, error: { code: 'PGRST205' } }) }) }) }
      : from(table)));
    try {
      expectStatus(await paymentHook(rzp.pay(ctx.ref)), 200);
    } finally {
      spy.mockRestore();
    }
    expect((await orderRow(ctx)).status).toBe('placed');
  });
});

describe('money that arrives late, or that nobody told us about', () => {
  const age = (ctx, minutes) => sql(`update payments set created_at = now() - make_interval(mins => $2) where order_id = $1`, [ctx.order.id, minutes]);

  it('the job finds a payment whose webhook never came', async () => {
    const ctx = await waitingOrder();
    rzp.pay(ctx.ref);
    expect(await reconcilePayments()).toMatchObject({ asked: 0 });
    await age(ctx, 10);
    expect(await reconcilePayments()).toMatchObject({ asked: 1, paid: 1 });
    expect((await orderRow(ctx)).status).toBe('placed');
    expect(await reconcilePayments()).toMatchObject({ asked: 0 });
  });

  it('a payment that lands after the order was cancelled is refunded in full, once', async () => {
    const ctx = await waitingOrder();
    expectStatus(await cancel(ctx), 200);
    const payment = rzp.pay(ctx.ref);
    await Promise.all([paymentHook(payment), paymentHook(payment, 'order.paid')]);
    expect((await orderRow(ctx)).status).toBe('cancelled');
    expect(rzp.refunds).toHaveLength(1);
    expect(rzp.refunds[0].amount).toBe(payment.amount);
  });

  it('says so when Razorpay cannot be asked about anything', async () => {
    const ctx = await waitingOrder();
    await age(ctx, 10);
    rzp.down = true;
    await expect(reconcilePayments()).rejects.toThrow(/could not be asked/);
  });
});

describe('refunds', () => {
  async function paid() {
    const ctx = await waitingOrder();
    ctx.payment = rzp.pay(ctx.ref);
    expectStatus(await paymentHook(ctx.payment), 200);
    return ctx;
  }
  const refundRow = async () => (await sql('select id, status, provider, provider_refund_ref, amount_paise from refunds'))[0];
  const later = () => reconcileRefunds({ now: new Date(Date.now() + 3_600_000) });

  it('cancelling a paid order refunds it; it is only “refunded” when Razorpay says so', async () => {
    const ctx = await paid();
    expectStatus(await cancel(ctx), 200);
    expect(rzp.refunds).toHaveLength(1);
    expect(await refundRow()).toMatchObject({ status: 'processing', provider: 'razorpay', provider_refund_ref: rzp.refunds[0].id, amount_paise: ctx.payment.amount });
    const done = { ...rzp.refunds[0], status: 'processed' };
    expect(expectStatus(await refundHook(done), 200).applied).toBe(true);
    expect(await orderRow(ctx)).toEqual({ status: 'cancelled', payment_status: 'refunded' });
    expect(expectStatus(await refundHook(done), 200).applied).toBe(false);
  });

  it('a lost answer never becomes a second refund', async () => {
    const ctx = await paid();
    rzp.loseAnswer = /\/refund$/;
    expectStatus(await cancel(ctx), 200);
    expect((await refundRow()).status).toBe('initiated');
    await later();
    expect(rzp.refunds).toHaveLength(1);
    expect(await refundRow()).toMatchObject({ status: 'processing', provider_refund_ref: rzp.refunds[0].id });
  });

  it('an event that overtakes our own request’s answer still finds its refund', async () => {
    const ctx = await paid();
    rzp.loseAnswer = /\/refund$/;
    expectStatus(await cancel(ctx), 200);
    expect(expectStatus(await refundHook({ ...rzp.refunds[0], status: 'processed' }), 200).applied).toBe(true);
    expect(await refundRow()).toMatchObject({ status: 'refunded', provider_refund_ref: rzp.refunds[0].id });
  });

  it('a refund that failed at Razorpay can be retried, and the retry is followed', async () => {
    const ctx = await paid();
    expectStatus(await cancel(ctx), 200);
    rzp.refunds[0].status = 'failed';
    await later();
    const row = await refundRow();
    expect(row.status).toBe('failed');
    expectStatus(await call('post', `/merchant/stores/${ctx.shop.store.id}/refunds/${row.id}/retry`, ctx.shop.merchant, {}), 200);
    expect(rzp.refunds).toHaveLength(2);
    expect(await refundRow()).toMatchObject({ status: 'processing', provider_refund_ref: rzp.refunds[1].id });
    rzp.refunds[1].status = 'processed';
    await later();
    expect((await refundRow()).status).toBe('refunded');
  });
});

describe('one payment for several shops', () => {
  it('places every shop’s order once, and refunds only the shop that was cancelled', async () => {
    const shops = [await flow.openShop(), await flow.openShop({ name: 'Other Shop' })];
    const customer = await flow.newCustomer();
    for (const shop of shops) {
      await flow.publish(shop);
      const rice = await flow.addRice(shop, { stock1kg: 10 });
      await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, 1);
    }
    const lines = shops.map((shop) => ({ storeId: shop.store.id, fulfilmentMode: 'pickup' }));
    const { quote } = expectStatus(await call('post', '/checkout/group/quote', customer.auth, { shops: lines }), 200);
    expect((await call('post', '/orders/group', customer.auth, {
      shops: lines.map((line, i) => ({ ...line, expectedTotalPaise: quote.shops[i].totals.totalPaise })),
      paymentMethod: 'online', expectedTotalPaise: quote.totals.totalPaise,
    }, { 'Idempotency-Key': 'razorpay-group-1' })).status).toBe(201);
    const orders = await sql('select id, total_paise from orders order by order_number');
    const { clientPayload } = expectStatus(await call('post', `/payments/${orders[0].id}/initiate`, customer.auth), 200);
    expect(clientPayload.amountPaise).toBe(quote.totals.totalPaise);

    const payment = rzp.pay(clientPayload.providerRef);
    await Promise.all([paymentHook(payment), paymentHook(payment, 'order.paid')]);
    expect(await sql('select distinct status, payment_status from orders')).toEqual([{ status: 'placed', payment_status: 'paid' }]);
    expect(await sql('select distinct status from payments')).toEqual([{ status: 'paid' }]);

    expectStatus(await call('post', `/orders/${orders[1].id}/cancel`, customer.auth, {}), 200);
    expect(rzp.refunds.map((r) => r.amount)).toEqual([orders[1].total_paise]);
    expect((await sql('select status from orders where id = $1', [orders[0].id]))[0].status).toBe('placed');
  });
});

describe('found in the money audit', () => {
  const age = (minutes) => sql(`update payments set created_at = now() - make_interval(mins => $1), paid_at = case when paid_at is null then null else now() - make_interval(mins => $1) end`, [minutes]);
  const failRpcOnce = (name) => {
    const rpc = supabaseAdmin.rpc.bind(supabaseAdmin);
    let failed = false;
    return vi.spyOn(supabaseAdmin, 'rpc').mockImplementation((fn, args) => {
      if (fn === name && !failed) {
        failed = true;
        return Promise.resolve({ data: null, error: { code: '57014', message: 'timeout' } });
      }
      return rpc(fn, args);
    });
  };

  it('a late payment whose refund could not be opened is refunded on the next try', async () => {
    for (const recover of ['webhook', 'job']) {
      const ctx = await waitingOrder();
      expectStatus(await cancel(ctx), 200);
      const payment = rzp.pay(ctx.ref);
      const spy = failRpcOnce('initiate_order_refund');
      expect((await paymentHook(payment, 'payment.captured', { eventId: `evt_late_${recover}` })).status).toBe(500);
      spy.mockRestore();
      const before = rzp.refunds.length;
      if (recover === 'webhook') expectStatus(await paymentHook(payment, 'payment.captured', { eventId: 'evt_late_webhook' }), 200);
      else {
        await age(10);
        await reconcilePayments();
      }
      expect(rzp.refunds.length - before).toBe(1);
    }
  });

  it('refunds the attempt that was captured, not one Razorpay let go', async () => {
    const ctx = await waitingOrder();
    rzp.pay(ctx.ref, 'refunded', { captured: false });
    const good = rzp.pay(ctx.ref);
    expectStatus(await paymentHook(good), 200);
    expectStatus(await cancel(ctx), 200);
    expect(rzp.refunds.map((r) => r.payment_id)).toEqual([good.id]);
  });

  it('a different amount is written on the payment and keeps the job failing', async () => {
    const ctx = await waitingOrder();
    rzp.pay(ctx.ref, 'captured', { amount: 100 });
    await age(10);
    await expect(reconcilePayments()).rejects.toThrow(/different amount/);
    expect((await orderRow(ctx)).status).toBe('pending_payment');
    expect((await sql('select failure_reason from payments'))[0].failure_reason).toMatch(/took 100 paise/);
  });

  it('one order that cannot be settled does not stop the job for the others', async () => {
    const bad = await waitingOrder();
    expectStatus(await cancel(bad), 200);
    rzp.pay(bad.ref);
    const good = await waitingOrder();
    rzp.pay(good.ref);
    await age(10);
    const rpc = supabaseAdmin.rpc.bind(supabaseAdmin);
    const spy = vi.spyOn(supabaseAdmin, 'rpc').mockImplementation((fn, args) => (fn === 'initiate_order_refund'
      ? Promise.resolve({ data: null, error: { code: 'XX000', message: 'broken' } }) : rpc(fn, args)));
    await reconcilePayments();
    await age(10);
    await expect(reconcilePayments()).rejects.toThrow(/could not be put on their orders/);
    spy.mockRestore();
    expect((await orderRow(good)).status).toBe('placed');
    await reconcilePayments();
    expect(rzp.refunds).toHaveLength(1);
  });

  it('a stale “failed” answer never overwrites “paid” on the order', async () => {
    const ctx = await waitingOrder();
    rzp.pay(ctx.ref, 'failed');
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    let raced = false;
    // The webhook lands after the browser's check wrote "failed" on the payment and before it wrote it on the order.
    const spy = vi.spyOn(supabaseAdmin, 'from').mockImplementation((table) => {
      const real = from(table);
      if (table !== 'orders') return real;
      const update = real.update.bind(real);
      real.update = (patch) => {
        if (patch.payment_status !== 'failed' || raced) return update(patch);
        raced = true;
        const chain = { eq: () => chain, in: () => chain, then: (ok, no) => paymentHook(rzp.pay(ctx.ref)).then(() => from('orders').update(patch).eq('id', ctx.order.id).in('payment_status', ['pending', 'processing', 'failed', 'cancelled'])).then(ok, no) };
        return chain;
      };
      return real;
    });
    expectStatus(await verify(ctx), 200);
    spy.mockRestore();
    expect(raced).toBe(true);
    expect(await orderRow(ctx)).toEqual({ status: 'placed', payment_status: 'paid' });
  });

  it('late news that the FIRST refund failed is not taken for the retry', async () => {
    const ctx = await waitingOrder();
    expectStatus(await paymentHook(rzp.pay(ctx.ref)), 200);
    expectStatus(await cancel(ctx), 200);
    rzp.refunds[0].status = 'failed';
    await reconcileRefunds({ now: new Date(Date.now() + 3_600_000) });
    const [row] = await sql('select id from refunds');
    rzp.loseAnswer = /\/refund$/;
    expectStatus(await call('post', `/merchant/stores/${ctx.shop.store.id}/refunds/${row.id}/retry`, ctx.shop.merchant, {}), 200);
    expectStatus(await refundHook(rzp.refunds[0], 'refund.failed'), 200);
    expect((await sql('select status from refunds'))[0].status).toBe('initiated');
    expectStatus(await refundHook({ ...rzp.refunds[1], status: 'processed' }), 200);
    expect((await sql('select status from refunds'))[0].status).toBe('refunded');
    expect(rzp.refunds).toHaveLength(2);
  });

  it('no answer, however long, is never called a failed refund', async () => {
    const ctx = await waitingOrder();
    expectStatus(await paymentHook(rzp.pay(ctx.ref)), 200);
    rzp.down = true;
    expectStatus(await cancel(ctx), 200);
    for (let i = 1; i <= 6; i += 1) await reconcileRefunds({ now: new Date(Date.now() + i * 7_200_000) }).catch(() => {});
    expect((await sql('select status from refunds'))[0].status).toBe('initiated');
    await expect(reconcileRefunds({ now: new Date(Date.now() + 90_000_000) })).rejects.toThrow(/no answer/);
    rzp.down = false;
    await reconcileRefunds({ now: new Date(Date.now() + 99_000_000) });
    expect(rzp.refunds).toHaveLength(1);
  });

  it('a failed part-refund cannot be paid again after the whole order was refunded', async () => {
    const ctx = await waitingOrder();
    expectStatus(await paymentHook(rzp.pay(ctx.ref)), 200);
    const [part] = await sql(
      `insert into refunds (order_id, payment_id, store_id, customer_id, amount_paise, currency, method, provider, reason, initiated_by, kind, status, failure_reason, failed_at)
       select o.id, p.id, o.store_id, o.customer_id, 1000, 'INR', 'provider', 'razorpay', 'Item not available', 'store', 'adjustment', 'failed', 'Low balance', now()
         from orders o join payments p on p.order_id = o.id where o.id = $1 returning id`, [ctx.order.id]);
    const retry = () => call('post', `/merchant/stores/${ctx.shop.store.id}/refunds/${part.id}/retry`, ctx.shop.merchant, {});
    expectStatus(await cancel(ctx), 200);
    expect((await retry()).status).toBe(409);
    expect(rzp.refunds).toHaveLength(1);
  });

  it('refuses test keys on a production server unless told to', () => {
    const live = {
      NODE_ENV: 'production', SUPABASE_URL: 'http://localhost', SUPABASE_ANON_KEY: 'a', SUPABASE_SERVICE_ROLE_KEY: 'b',
      PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: HOOK_SECRET,
    };
    expect(() => loadEnv(live)).toThrow(/takes no money/);
    expect(() => loadEnv({ ...live, RAZORPAY_ALLOW_TEST_KEYS: 'true' })).not.toThrow(/takes no money/);
  });
});

describe('switching providers', () => {
  it('with Razorpay on, the mock can no longer confirm anything', async () => {
    env.PAYMENT_PROVIDER = 'mock';
    const shop = await flow.openShop();
    await flow.publish(shop);
    const rice = await flow.addRice(shop, { stock1kg: 10 });
    const customer = await flow.newCustomer();
    await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, 1);
    const { order } = expectStatus(await flow.placeOrder(customer, { storeId: shop.store.id, paymentMethod: 'online' }), 201);
    const { clientPayload } = expectStatus(await call('post', `/payments/${order.id}/initiate`, customer.auth), 200);

    env.PAYMENT_PROVIDER = 'razorpay';
    expect((await call('post', `/payments/${order.id}/verify`, customer.auth, { outcome: 'success' })).status).toBe(409);
    const raw = JSON.stringify({ event: 'success', providerRef: clientPayload.providerRef });
    const res = await api().post(url('/payments/webhook')).set('Content-Type', 'application/json').set('X-CPSE-Signature', mockSign(raw)).send(raw);
    expect(res.status).toBe(404);
    expect((await sql('select status from orders where id = $1', [order.id]))[0].status).toBe('pending_payment');
  });

  it('is off by default, and refuses to start half-configured', () => {
    const base = { NODE_ENV: 'test' };
    expect(loadEnv(base).PAYMENT_PROVIDER).toBe('mock');
    expect(() => loadEnv({ ...base, PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test_abc' })).toThrow(/RAZORPAY_KEY_SECRET/);
  });

  it('has no Razorpay webhook address until its secret is set', async () => {
    env.RAZORPAY_WEBHOOK_SECRET = undefined;
    expect((await hook('payment.captured', {})).status).toBe(404);
  });
});
