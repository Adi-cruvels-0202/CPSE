import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError, badRequest, internal, unauthorized } from '../../lib/errors.js';
import { methods as offeredMethods } from './mock.provider.js';

/**
 * Razorpay (Standard Checkout), item M6. Off unless PAYMENT_PROVIDER=razorpay.
 *
 *   initiate       one Razorpay order per payment; the browser opens Checkout on it
 *   verify         checks the browser's signature, then asks Razorpay itself
 *   handleWebhook  signature over the raw body; dedupe by x-razorpay-event-id
 *   refund         asks for money back once per refund, however often it is retried
 *
 * payments.provider_ref holds the Razorpay ORDER id. A customer can try several
 * times on one order; Razorpay lets only one of those payments be captured.
 *
 * Nothing about the card, UPI handle or bank is kept: `raw` carries ids, the
 * method name and the status only.
 */

export const NAME = 'razorpay';
export const webhookHeaders = { signature: 'x-razorpay-signature', eventId: 'x-razorpay-event-id' };

const API = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = 8000;

export const methods = offeredMethods;

function keys() {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) throw internal('Razorpay is not configured.');
  return { id: env.RAZORPAY_KEY_ID, secret: env.RAZORPAY_KEY_SECRET };
}

/** Razorpay did not give a usable answer. The outcome is unknown: ask again, never guess. */
const unavailable = (why) =>
  new AppError(503, 'PAYMENT_PARTNER_UNAVAILABLE', 'Our payment partner is not answering. Please try again in a minute.', { why });

/** One API call. 4xx answers come back to the caller; anything uncertain throws. */
async function request(method, path, { body, headers = {} } = {}) {
  const { id, secret } = keys();
  let res;
  let json;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    json = await res.json();
  } catch (error) {
    throw unavailable(error?.name === 'TimeoutError' ? 'timeout' : 'no answer');
  }
  // 401/403 is our own setup, not the customer's payment: nothing is known about it.
  // 409 is a repeat of a request that is still being handled.
  if (res.status >= 500 || [401, 403, 409, 429].includes(res.status)) throw unavailable(`HTTP ${res.status}`);
  return { ok: res.ok, json, reason: json?.error?.description ?? null };
}

async function get(path) {
  const answer = await request('GET', path);
  if (!answer.ok) throw unavailable(answer.reason ?? 'refused');
  return answer.json;
}

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text, 'utf8').digest('hex');

/** Constant time, so a wrong signature does not leak how much of it was right. */
function same(expected, given) {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(given ?? '').toLowerCase(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ── Paying ──────────────────────────────────────────────────────────────────

/** The Razorpay order for a payment. The receipt is our payment id, so a lost answer never makes a second one. */
async function orderFor({ order, payment }) {
  if (payment.provider_ref) return payment.provider_ref;
  const created = await request('POST', '/orders', {
    body: {
      amount: payment.amount_paise,
      currency: payment.currency,
      receipt: payment.id,
      notes: { cpse_order: order.order_number },
      payment: { capture: 'automatic', capture_options: { automatic_expiry_period: 30, manual_expiry_period: 7200, refund_speed: 'normal' } },
    },
  });
  if (created.ok) return created.json.id;
  // Already created by a request whose answer we never saw.
  const { items = [] } = await get(`/orders?receipt=${encodeURIComponent(payment.id)}`);
  const existing = items.find((item) => item.receipt === payment.id && item.amount === payment.amount_paise);
  if (!existing) throw new AppError(422, 'PAYMENT_NOT_STARTED', 'The payment could not be started. Please choose another way to pay.');
  return existing.id;
}

export async function initiate({ order, payment }) {
  const providerRef = await orderFor({ order, payment });
  return {
    providerRef,
    status: 'processing',
    clientPayload: {
      provider: NAME,
      // The key ID is public by design; the secret never leaves the server.
      keyId: keys().id,
      providerRef,
      amountPaise: payment.amount_paise,
      currency: payment.currency,
      orderNumber: order.order_number,
      // For the older app, which only knows how to go to a page.
      checkoutUrl: `/v2/payment/${order.id}`,
    },
  };
}

/**
 * `live`: real money or test money, which decides whether a shop is later paid
 * for it (migration 0070). Known only when Razorpay answered OUR key.
 */
const isLive = () => keys().id.startsWith('rzp_live_');
const rawOf = (payment, live = isLive()) => ({ provider: NAME, live, paymentId: payment.id, method: payment.method ?? null, status: payment.status });
const paymentsOf = async (providerRef) => (await get(`/orders/${encodeURIComponent(providerRef)}/payments`)).items ?? [];
const matches = (item, payment) => item.amount === payment.amount_paise && item.currency === payment.currency;

/**
 * What Razorpay says about a payment. The browser's ids and signature are
 * checked, but only Razorpay's own answer decides. With nothing from the
 * browser (it was closed, or the job is asking) the answer is found the same way.
 */
export async function verify({ order, payment, input = {} }) {
  const waiting = { providerRef: payment.provider_ref, status: 'processing', failureReason: null, raw: { provider: NAME } };
  if (!payment.provider_ref) return { ...waiting, status: payment.status };
  if (input.razorpayPaymentId || input.razorpaySignature) {
    // Over OUR stored order id, so a signature from another order never fits.
    if (!same(hmac(keys().secret, `${payment.provider_ref}|${input.razorpayPaymentId ?? ''}`), input.razorpaySignature)) {
      throw badRequest('This payment confirmation does not belong to this order.');
    }
  }

  const attempts = await paymentsOf(payment.provider_ref);
  const captured = attempts.find((item) => item.status === 'captured' && matches(item, payment));
  if (captured) return { ...waiting, status: 'paid', raw: rawOf(captured) };

  // Taken, but not the amount we asked for (an offer, or fees added on
  // Razorpay's side). Never an answer of "paid"; people have to look at it.
  const odd = attempts.find((item) => item.status === 'captured');
  if (odd) return { ...waiting, status: payment.status, mismatchPaise: odd.amount, raw: rawOf(odd) };

  // Authorised but not taken yet. Take it only while the order still wants it;
  // otherwise Razorpay releases the money to the customer by itself.
  const authorised = attempts.find((item) => item.status === 'authorized' && matches(item, payment));
  if (authorised) {
    if (order.status !== 'pending_payment') return waiting;
    const taken = await request('POST', `/payments/${encodeURIComponent(authorised.id)}/capture`, {
      body: { amount: payment.amount_paise, currency: payment.currency },
    });
    return taken.ok && taken.json.status === 'captured' ? { ...waiting, status: 'paid', raw: rawOf(taken.json) } : waiting;
  }

  const last = [...attempts].sort((a, b) => b.created_at - a.created_at)[0];
  if (last?.status === 'failed') {
    return { ...waiting, status: 'failed', failureReason: (last.error_description ?? 'The payment did not go through.').slice(0, 300), raw: rawOf(last) };
  }
  return waiting;
}

/** Was a recorded payment real (true) or test (false) money? Null when the key we have now does not know it. */
export async function modeOf(payment) {
  if (!payment.provider_ref || !payment.raw_payload?.paymentId) return null;
  const answer = await request('GET', `/payments/${encodeURIComponent(payment.raw_payload.paymentId)}`);
  return answer.ok && answer.json.order_id === payment.provider_ref ? isLive() : null;
}

// ── Refunds ─────────────────────────────────────────────────────────────────

const REFUND_STATUS = { pending: 'processing', processed: 'refunded', failed: 'failed' };
const refundRaw = (item) => ({ provider: NAME, refundId: item.id, paymentId: item.payment_id, status: item.status });
const toRefund = (item) => ({
  status: REFUND_STATUS[item.status] ?? 'processing',
  providerRefundRef: item.id,
  failureReason: item.status === 'failed' ? 'The payment partner could not complete the refund.' : null,
  raw: refundRaw(item),
});

/**
 * Asks for one refund. Looks first for one already made for this refund row
 * (a lost answer), and sends an idempotency key as well. A refund Razorpay
 * reported as failed may be asked for again, under the next key.
 */
export async function refund({ payment, refund: row }) {
  const failed = (failureReason) => ({ status: 'failed', providerRefundRef: null, failureReason, raw: { provider: NAME } });
  if (!payment.provider_ref) return failed('The original payment has no gateway reference to refund against.');
  // The attempt we recorded as paid. Without it, the captured one: another try on
  // the same order can also say "refunded" when Razorpay let its money go untaken.
  const attempts = await paymentsOf(payment.provider_ref);
  const taken = attempts.find((item) => item.id === payment.raw_payload?.paymentId)
    ?? attempts.find((item) => item.status === 'captured' && matches(item, payment))
    ?? attempts.find((item) => item.status === 'refunded' && item.captured && matches(item, payment));
  if (!taken) return failed('The payment partner holds no completed payment for this order.');

  const { items = [] } = await get(`/payments/${encodeURIComponent(taken.id)}/refunds?count=100`);
  const mine = items.filter((item) => item.notes?.cpse_refund_id === row.id);
  const live = mine.find((item) => item.status !== 'failed');
  if (live) return toRefund(live);

  const key = `${row.id}-${mine.length}`;
  const made = await request('POST', `/payments/${encodeURIComponent(taken.id)}/refund`, {
    headers: { 'x-refund-idempotency': key },
    body: { amount: row.amount_paise, speed: 'normal', receipt: key, notes: { cpse_refund_id: row.id } },
  });
  if (!made.ok) return failed((made.reason ?? 'The payment partner declined the refund.').slice(0, 300));
  return toRefund(made.json);
}

/** Where a refund stands: the reconciliation path. */
export async function fetchRefund({ providerRefundRef }) {
  if (!providerRefundRef) return { status: 'unknown', raw: { provider: NAME } };
  return toRefund(await get(`/refunds/${encodeURIComponent(providerRefundRef)}`));
}

// ── Webhooks ────────────────────────────────────────────────────────────────

const PAYMENT_EVENTS = { 'payment.captured': 'paid', 'order.paid': 'paid', 'payment.failed': 'failed' };
const REFUND_EVENTS = { 'refund.created': 'processing', 'refund.processed': 'refunded', 'refund.failed': 'failed' };

/**
 * Checks the signature over the exact bytes sent, then reads those same bytes.
 * Events we do not act on come back as `ignored`, to be acknowledged.
 */
export function handleWebhook({ rawBody, signature, eventId }) {
  if (!env.RAZORPAY_WEBHOOK_SECRET) throw internal('Razorpay webhooks are not configured.');
  if (!signature) throw unauthorized('This webhook is not signed.');
  if (!same(hmac(env.RAZORPAY_WEBHOOK_SECRET, rawBody ?? ''), signature)) throw unauthorized('The webhook signature did not match.');

  const body = JSON.parse(rawBody);
  // Without the header, the same bytes are the same event.
  const id = eventId || `sha256:${crypto.createHash('sha256').update(rawBody).digest('hex')}`;
  const base = { eventId: id, eventType: String(body.event ?? 'unknown').slice(0, 60) };
  const payment = body.payload?.payment?.entity;
  const refunded = body.payload?.refund?.entity;

  if (PAYMENT_EVENTS[body.event] && payment?.order_id) {
    const status = PAYMENT_EVENTS[body.event];
    return {
      ...base, kind: 'payment', providerRef: payment.order_id, status,
      amountPaise: payment.currency === 'INR' ? payment.amount : -1,
      failureReason: status === 'failed' ? (payment.error_description ?? 'The payment did not go through.').slice(0, 300) : null,
      // The test and live webhooks may share a secret, so an event cannot say which it is.
      raw: rawOf(payment, null),
    };
  }
  if (REFUND_EVENTS[body.event] && refunded?.id) {
    // The refund's own status is the truth: refund.created can already be processed.
    const known = toRefund(refunded);
    return {
      ...base, kind: 'refund', providerRefundRef: refunded.id, refundId: refunded.notes?.cpse_refund_id ?? null,
      status: body.event === 'refund.created' ? known.status : REFUND_EVENTS[body.event],
      failureReason: body.event === 'refund.failed' ? 'The payment partner could not complete the refund.' : null,
      raw: known.raw,
    };
  }
  return { ...base, kind: 'ignored' };
}
