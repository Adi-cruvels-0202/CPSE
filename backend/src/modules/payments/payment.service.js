import { supabaseAdmin } from '../../lib/supabase.js';
import { internal, notFound, conflict, unprocessable } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { env } from '../../config/env.js';
import { paymentProvider, providerForPaying } from './provider.js';
import { findOwnedOrder, transitionOrder, getOrder } from '../orders/order.service.js';
import { orderStatusForPayment } from '../orders/order.state.js';
import * as notifications from '../notifications/notification.service.js';
import { emitToStore } from '../notifications/merchantNotification.service.js';
import * as refunds from '../refunds/refund.service.js';
import { isTerminal } from '../orders/order.state.js';

/**
 * Payments — checklist 7.10 – 7.16.
 *
 * Two rules the whole module is built around:
 *
 *  - An order is never marked paid on a client's say-so (7.13). Only a
 *    provider answer — a verified webhook or a provider-side verification —
 *    writes `paid`.
 *  - No card, UPI handle or bank credential is ever stored (7.14). The portal
 *    holds the provider's reference and its own amount, nothing else. The raw
 *    payload column keeps the gateway's response for reconciliation, and the
 *    gateway does not put instrument details in it.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

const PAYMENT_COLUMNS = `
  id, order_id, checkout_group_id, parent_payment_id, provider, provider_ref, amount_paise, currency, status,
  failure_reason, paid_at, created_at, updated_at
`;

/** Terminal payment states — a webhook replay must not move them (7.11). */
const SETTLED = ['paid', 'refunded', 'cancelled'];

async function findPaymentForOrder(orderId) {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .select(PAYMENT_COLUMNS)
    .eq('order_id', orderId)
    .order('created_at', { ascending: false })
    .limit(1);

  fail(error, 'Could not load the payment.');
  const allocation = (data ?? [])[0] ?? null;
  if (allocation?.parent_payment_id) {
    const { data: parent, error: parentError } = await supabaseAdmin.from('payments')
      .select(PAYMENT_COLUMNS).eq('id', allocation.parent_payment_id).maybeSingle();
    fail(parentError, 'Could not load the combined payment.');
    return parent ?? allocation;
  }
  return allocation;
}

async function findPaymentByRef(provider, providerRef) {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .select(PAYMENT_COLUMNS)
    .eq('provider', provider)
    .eq('provider_ref', providerRef)
    .maybeSingle();

  fail(error, 'Could not load the payment.');
  return data ?? null;
}

/** States an answer from the gateway may still change. */
const OPEN = ['pending', 'processing', 'failed'];

/**
 * Writes to a payment that is not settled yet. Returns null when it already is:
 * the webhook and the customer's browser often confirm the same payment at the
 * same moment, and only one of them may act on it.
 */
async function updateOpenPayment(paymentId, patch) {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .update(patch)
    .eq('id', paymentId)
    .in('status', OPEN)
    .select(PAYMENT_COLUMNS)
    .maybeSingle();

  fail(error, 'Could not update the payment.');
  return data ?? null;
}

/**
 * Checklist 7.10. Opens (or reopens) an attempt and hands the client whatever
 * the gateway needs. Nothing here decides an outcome.
 */
export async function initiatePayment(customerId, orderId) {
  const order = await findOwnedOrder(customerId, orderId);
  const payment = await findPaymentForOrder(order.id);

  // A cash order has no payment row; there is nothing to initiate.
  if (!payment) {
    throw unprocessable('NOT_AN_ONLINE_ORDER', 'This order is not being paid for online.');
  }
  if (SETTLED.includes(payment.status)) {
    throw conflict('This payment has already been settled.');
  }
  // Taking money for an order that has ended would only mean refunding it.
  if (order.status !== 'pending_payment') {
    throw conflict('This order is no longer waiting for payment.', { status: order.status });
  }

  const result = await providerForPaying(payment.provider).initiate({ order, payment });

  const updated = await updateOpenPayment(payment.id, {
    provider_ref: result.providerRef,
    status: result.status ?? 'processing',
  });
  if (!updated) throw conflict('This payment has already been settled.');
  if (payment.checkout_group_id) {
    const { error: allocationError } = await supabaseAdmin.from('payments')
      // provider_ref is unique per provider. Store the one shared reference on
      // the parent charge only; child rows are amount/status allocations.
      .update({ status: result.status ?? 'processing' })
      .eq('parent_payment_id', payment.id)
      .in('status', OPEN);
    fail(allocationError, 'Could not update shop payment allocations.');
  }

  return { payment: toPublicPaymentRow(updated), clientPayload: result.clientPayload };
}

/**
 * Checklist 7.12. The browser comes back from the gateway and we ask the
 * provider what happened. The client's claim is only a prompt to check.
 */
export async function verifyPayment(customerId, orderId, input) {
  const order = await findOwnedOrder(customerId, orderId);
  const payment = await findPaymentForOrder(order.id);

  if (!payment) {
    throw unprocessable('NOT_AN_ONLINE_ORDER', 'This order is not being paid for online.');
  }

  // Already settled: answer with the settled state rather than re-applying it.
  if (SETTLED.includes(payment.status)) {
    await finishPaid(payment, 'system');
    return { order: await getOrder(customerId, order.id), payment: toPublicPaymentRow(payment) };
  }

  const outcome = await providerForPaying(payment.provider).verify({ order, payment, input });

  const updated = await applyOutcome(order, payment, outcome, 'system');

  return { order: await getOrder(customerId, order.id), payment: toPublicPaymentRow(updated) };
}

/**
 * Checklist 7.11. Signature-verified by the provider, and idempotent: a
 * gateway that delivers the same event three times must produce one state
 * change, not three.
 */
export async function handleWebhook({ rawBody, signature, body, eventId, providerName }) {
  const provider = paymentProvider(providerName);
  const event = provider.handleWebhook({ rawBody, signature, body, eventId });

  const seen = await receiveEvent(providerName, event);
  if (seen.duplicate) return { applied: false, reason: 'DUPLICATE_EVENT' };
  const result = await applyEvent(providerName, event);
  await finishEvent(seen.id, result);
  return result;
}

/** 0066 is not applied yet: events are then only told apart by the state they would change. */
const MISSING_TABLE = new Set(['42P01', 'PGRST205']);

/** Notes that an event arrived. Only a repeat of one that was FINISHED is a duplicate. */
async function receiveEvent(provider, event) {
  // The mock's refund events are told apart by record_refund_update(); it names no other event.
  if (!event.eventType) return { id: null, duplicate: false };
  const { data, error } = await supabaseAdmin
    .from('payment_webhook_events')
    .insert({ provider, event_id: event.eventId, event_type: event.eventType })
    .select('id')
    .maybeSingle();
  if (!error) return { id: data?.id ?? null, duplicate: false };
  if (MISSING_TABLE.has(error.code)) return { id: null, duplicate: false };
  if (error.code !== '23505') throw internal('Could not record the webhook.');
  const { data: first, error: readError } = await supabaseAdmin
    .from('payment_webhook_events')
    .select('id, processed_at')
    .eq('provider', provider)
    .eq('event_id', event.eventId)
    .maybeSingle();
  fail(readError, 'Could not load the webhook.');
  return { id: first?.id ?? null, duplicate: Boolean(first?.processed_at) };
}

async function finishEvent(id, result) {
  if (!id) return;
  const { error } = await supabaseAdmin
    .from('payment_webhook_events')
    .update({ processed_at: new Date().toISOString(), result: result.applied ? 'APPLIED' : (result.reason ?? 'NO_CHANGE') })
    .eq('id', id);
  // The event did its work; a repeat of it changes nothing.
  if (error) logger.warn('Could not mark a webhook as finished', { eventRowId: id });
}

async function applyEvent(providerName, event) {
  if (event.kind === 'ignored') return { applied: false, reason: 'NOT_USED' };
  if (event.kind === 'refund') return refunds.handleRefundEvent(providerName, event);

  const payment = await findPaymentByRef(providerName, event.providerRef);
  // An unknown reference is acknowledged, not errored: a gateway that gets a
  // 4xx will retry forever, and there is nothing here to retry into.
  if (!payment) {
    logger.warn('Webhook for an unknown payment reference', { providerRef: event.providerRef });
    return { applied: false, reason: 'UNKNOWN_REFERENCE' };
  }

  if (SETTLED.includes(payment.status)) {
    // The replay case. Already settled, so there is nothing to do, unless the
    // first attempt stopped after the payment and before its orders.
    if (event.status === 'paid') await finishPaid(payment, 'payment_webhook');
    return { applied: false, reason: 'ALREADY_SETTLED', status: payment.status };
  }

  // A mismatched amount means the event is not about this order as we know it.
  if (event.amountPaise !== null && event.amountPaise !== undefined && event.amountPaise !== payment.amount_paise) {
    logger.error('Webhook amount does not match the payment', {
      providerRef: event.providerRef,
      expected: payment.amount_paise,
      received: event.amountPaise,
    });
    if (event.status === 'paid') await noteMismatch(payment, event.amountPaise, event.raw);
    return { applied: false, reason: 'AMOUNT_MISMATCH' };
  }

  const orderRows = await ordersOf(payment);
  if (!orderRows.length) return { applied: false, reason: 'UNKNOWN_ORDER' };
  await applyOutcome(orderRows[0], payment, event, 'payment_webhook');
  return { applied: true, status: event.status };
}

/**
 * The gateway took an amount that is not the order's. The order is not placed;
 * the payment says what happened, and reconcilePayments() keeps failing loudly
 * until someone returns the money or settles it.
 */
async function noteMismatch(payment, takenPaise, raw) {
  await updateOpenPayment(payment.id, {
    failure_reason: `The gateway took ${takenPaise} paise for a payment of ${payment.amount_paise} paise. Check it in the gateway's dashboard.`,
    raw_payload: { ...raw, mismatchPaise: takenPaise },
  });
}

const ORDER_FIELDS = 'id, order_number, status, payment_status, customer_id, store_id, fulfilment_mode';

/** The order a payment is for, or every shop's order of a combined checkout. */
async function ordersOf(payment) {
  const query = supabaseAdmin.from('orders').select(ORDER_FIELDS);
  const { data, error } = payment.checkout_group_id
    ? await query.eq('checkout_group_id', payment.checkout_group_id)
    : await query.eq('id', payment.order_id);
  fail(error, 'Could not load the order.');
  return data ?? [];
}

/**
 * Checklist 7.15. The one place a payment result touches an order, so the two
 * states can never disagree:
 *
 *   paid      → the order leaves pending_payment and becomes placed
 *   cancelled → the order is cancelled
 *   failed    → the order stays where it is, so the customer can try again
 *
 * The payment row is settled first and by one caller only; that caller then
 * moves the orders. A combined payment moves every shop's order, but each
 * merchant still receives and manages only their own.
 */
async function applyOutcome(orderRow, payment, outcome, changedBy) {
  if (outcome.mismatchPaise !== undefined) {
    await noteMismatch(payment, outcome.mismatchPaise, outcome.raw);
    return payment;
  }
  // Asked again, same answer: nothing to record and nobody to tell twice.
  if (outcome.status === payment.status && payment.provider !== 'mock') return payment;

  const updated = await updateOpenPayment(payment.id, {
    status: outcome.status,
    provider_ref: outcome.providerRef ?? payment.provider_ref,
    failure_reason: outcome.failureReason ?? null,
    paid_at: outcome.status === 'paid' ? new Date().toISOString() : null,
    raw_payload: outcome.raw ?? {},
  });
  if (!updated) {
    // Someone else settled it a moment ago and is moving the orders.
    const { data, error } = await supabaseAdmin.from('payments').select(PAYMENT_COLUMNS).eq('id', payment.id).maybeSingle();
    fail(error, 'Could not load the payment.');
    if (!data) throw notFound('Payment');
    return data;
  }
  await allocate(updated, outcome);
  const orderRows = payment.checkout_group_id ? await ordersOf(payment) : [orderRow];
  if (!orderRows.length) throw notFound('Checkout orders');
  await settleOrders(orderRows, outcome, changedBy, payment);
  return updated;
}

/** Each shop's share of a combined payment follows the payment. */
async function allocate(payment, outcome) {
  if (!payment.checkout_group_id) return;
  const { error } = await supabaseAdmin.from('payments')
    .update({ status: outcome.status, failure_reason: outcome.failureReason ?? null, paid_at: outcome.status === 'paid' ? (payment.paid_at ?? new Date().toISOString()) : null })
    .eq('parent_payment_id', payment.id)
    .in('status', OPEN);
  fail(error, 'Could not update shop payment allocations.');
}

/**
 * Finishes a paid payment whose orders were not all told, because the server
 * stopped in between. Nothing to do in the ordinary case.
 */
async function finishPaid(payment, changedBy) {
  if (payment.status !== 'paid') return;
  const behind = (await ordersOf(payment)).filter((row) => !['paid', 'refunded'].includes(row.payment_status));
  if (!behind.length) return;
  await allocate(payment, { status: 'paid' });
  await settleOrders(behind, { status: 'paid' }, changedBy, payment);
}

/** One shop's order that cannot be moved must not hold up the others. It is reported at the end. */
async function settleOrders(orderRows, outcome, changedBy, payment) {
  let problem = null;
  for (const row of orderRows) {
    try {
      await settleOrder(row, outcome, changedBy, { combined: Boolean(payment.checkout_group_id) });
    } catch (error) {
      problem ??= error;
      logger.error('Could not settle an order after its payment', { orderId: row.id, reason: error?.message });
    }
  }
  if (problem) throw problem;
}

async function settleOrder(orderRow, outcome, changedBy, { combined }) {
  let row = orderRow;
  let moved = false;
  const next = orderStatusForPayment(row.status, outcome.status);
  if (next) {
    const label = combined ? 'Combined payment' : 'Payment';
    try {
      await transitionOrder(row, next, {
        changedBy,
        note: outcome.status === 'paid' ? `${label} confirmed` : `${label} cancelled`,
        patch: { payment_status: outcome.status },
      });
      moved = true;
    } catch (error) {
      // Cancelled or expired while the money was on its way, or moved by another
      // caller. Read it again and settle it as it is now.
      const { data } = await supabaseAdmin.from('orders').select(ORDER_FIELDS).eq('id', row.id).maybeSingle();
      if (!data || data.status === row.status) throw error;
      row = data;
      if (['paid', 'refunded'].includes(row.payment_status)) return;
    }
  }

  // Checklist 9.3. Told whether or not the order moves: a failed payment leaves
  // the order where it is, and that is when the customer has to act.
  await notifications.notifyPaymentOutcome(row, outcome.status, { failureReason: outcome.failureReason ?? null });

  if (moved) {
    if (next === 'placed') {
      await emitToStore(row.store_id, {
        type: 'order_placed',
        title: `New order ${row.order_number} (paid online)`,
        payload: { order_id: row.id, order_number: row.order_number },
        dedupeKey: `order_placed:${row.id}`,
      });
    }
    return;
  }

  // The money arrived after the order had already ended (the expiry sweep, or
  // the customer cancelling mid-payment). It is owed back. First, because an
  // order that says "paid" is finished with: nothing looks at it again.
  if (outcome.status === 'paid' && isTerminal(row.status) && row.status !== 'completed') {
    await refunds.refundLateCapture(row.id);
  }

  // No status change, but the order's payment_status must still follow. Never
  // back from paid or refunded: this answer may be older than that one.
  const { error } = await supabaseAdmin.from('orders').update({ payment_status: outcome.status })
    .eq('id', row.id).in('payment_status', [...OPEN, 'cancelled']);
  fail(error, 'Could not update the order payment status.');
}

const RECONCILE_WINDOW_MS = 3 * 86_400_000;
const RECONCILE_AFTER_MS = 5 * 60_000;

const PAGE = 500;

/** Every row of a query, page by page, so a busy day never hides an open payment. */
async function everyRow(query) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query().range(from, from + PAGE - 1);
    if (error) throw new Error('Could not load payments to check.');
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE) return rows;
  }
}

/** Of these paid payments, the few with an order that still does not say paid. */
async function withOrdersBehind(payments) {
  const behind = [];
  for (let i = 0; i < payments.length; i += 100) {
    const some = payments.slice(i, i + 100);
    for (const [column, key] of [['id', 'order_id'], ['checkout_group_id', 'checkout_group_id']]) {
      const ids = some.map((payment) => payment[key]).filter(Boolean);
      if (!ids.length) continue;
      const { data, error } = await supabaseAdmin.from('orders').select(`id, checkout_group_id`).in(column, ids).in('payment_status', [...OPEN, 'cancelled']);
      if (error) throw new Error('Could not load the orders of paid payments.');
      const hit = new Set((data ?? []).map((order) => order[column]));
      behind.push(...some.filter((payment) => hit.has(payment[key])));
    }
  }
  return [...new Set(behind)];
}

/**
 * Background job: asks the gateway about payments that are still open. Covers a
 * customer who paid and closed the browser when the webhook never arrived, and
 * money that landed after the order expired (it is refunded). The mock has
 * nothing to ask.
 */
export async function reconcilePayments({ now = new Date() } = {}) {
  const summary = { asked: 0, paid: 0, unreachable: 0 };
  let mismatched = 0;
  let unfinished = 0;
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) return summary;
  const since = new Date(now.getTime() - RECONCILE_WINDOW_MS).toISOString();
  const until = new Date(now.getTime() - RECONCILE_AFTER_MS).toISOString();
  const top = () => supabaseAdmin.from('payments').select(PAYMENT_COLUMNS).eq('provider', 'razorpay').is('parent_payment_id', null);

  const paid = await everyRow(() => top().eq('status', 'paid').gte('paid_at', since).lte('paid_at', until).order('id'));
  for (const payment of await withOrdersBehind(paid)) {
    try {
      await finishPaid(payment, 'system');
    } catch {
      unfinished += 1; // logged where it happened
    }
  }

  const open = await everyRow(() =>
    top().not('provider_ref', 'is', null).in('status', OPEN).gte('created_at', since).lte('created_at', until).order('id'));
  for (const payment of open) {
    summary.asked += 1;
    try {
      const orderRows = await ordersOf(payment);
      if (!orderRows.length) continue;
      const waiting = orderRows.find((row) => row.status === 'pending_payment') ?? orderRows[0];
      const outcome = await paymentProvider(payment.provider).verify({ order: waiting, payment, input: {} });
      if (outcome.mismatchPaise !== undefined) mismatched += 1;
      else if (outcome.status === payment.status) continue;
      await applyOutcome(orderRows[0], payment, outcome, 'system');
      if (outcome.status === 'paid') summary.paid += 1;
    } catch (reason) {
      summary.unreachable += 1;
      logger.warn('Could not check an open payment', { paymentId: payment.id, reason: reason?.message });
    }
  }
  // Everything that could be done is done; a failed run is how operations hear of the rest.
  if (unfinished) throw new Error(`${unfinished} paid payment(s) could not be put on their orders.`);
  if (mismatched) throw new Error(`${mismatched} payment(s) were taken for a different amount than the order. Check them in the gateway's dashboard.`);
  if (summary.asked > 0 && summary.unreachable === summary.asked) throw new Error('The payment partner could not be asked about any open payment.');
  return summary;
}

export const toPublicPaymentRow = (row) => ({
  id: row.id,
  orderId: row.order_id,
  provider: row.provider,
  providerRef: row.provider_ref ?? null,
  amountPaise: row.amount_paise,
  currency: row.currency,
  status: row.status,
  failureReason: row.failure_reason ?? null,
  paidAt: row.paid_at ?? null,
});
