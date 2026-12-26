import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import * as customerNotifications from '../notifications/notification.service.js';
import { STATUS_LABELS, ORDER_STATUSES } from '../orders/order.state.js';
import { transitionOrder } from '../orders/order.service.js';
import { refundViewForOrder, adjustmentRefundsForOrder, refundsForOrder, settleRefund } from '../refunds/refund.service.js';
import { substitutionsForOrder } from '../substitutions/substitution.service.js';
import { coinsReturnedFor } from '../rewards/rewards.service.js';

/**
 * A merchant's orders — MERCHANT_API.md, Orders; MERCHANT_RULES §6.
 * `store` is the caller's own store (requireStoreOwner).
 *
 * The states are the customer side's (D-7), and every action goes through
 * transitionOrder — the single writer of orders.status — so the customer is
 * notified of each one and the stock trigger (migration 0030) releases or
 * deducts with it. Nothing here touches stock or sends a notification itself.
 */

const ORDER_COLUMNS = `
  id, order_number, store_id, customer_id, fulfilment_mode, status, payment_status,
  payment_method, cancelled_by, substitution_preference, delivery_address, subtotal_paise, discount_paise, delivery_fee_paise, tax_paise,
  total_paise, customer_note, cancellation_reason, placed_at, accepted_at, rejected_at,
  completed_at, cancelled_at, created_at, updated_at, items_changed_at, coins_redeemed, coin_discount_paise
`;

// ── What the merchant may do ─────────────────────────────────────────────────

/**
 * The buttons the merchant app shows, decided here so the screen never
 * re-implements the rules. Every action below checks against this same list.
 *
 *   placed            accept, reject
 *   accepted          status:preparing, reject, cancel
 *   preparing         status:ready_for_pickup | status:out_for_delivery, cancel
 *   ready / out       complete, cancel
 *
 * pending_payment has none: only a confirmed payment moves it. A placed order
 * is rejected, not cancelled — nothing has been agreed yet (MERCHANT_RULES O-1).
 */
export function allowedActions(order) {
  switch (order.status) {
    case 'placed':
      return ['accept', 'reject'];
    case 'accepted':
      return ['status:preparing', 'reject', 'cancel'];
    case 'preparing':
      return [
        order.fulfilment_mode === 'delivery' ? 'status:out_for_delivery' : 'status:ready_for_pickup',
        'cancel',
      ];
    case 'ready_for_pickup':
    case 'out_for_delivery':
      return ['complete', 'cancel'];
    default:
      return [];
  }
}

function assertAllowed(order, action) {
  if (allowedActions(order).includes(action)) return;

  const label = STATUS_LABELS[order.status]?.toLowerCase() ?? order.status;
  const why =
    order.status === 'pending_payment'
      ? 'It is waiting for the customer to pay.'
      : action === 'cancel' && order.status === 'placed'
        ? 'Reject it instead — it has not been accepted yet.'
        : `It is ${label}.`;
  throw conflict(`This order cannot be changed that way. ${why}`, { status: order.status, action });
}

// ── Shapes ───────────────────────────────────────────────────────────────────

const toItem = (row) => ({
  id: row.id,
  productId: row.product_id ?? null,
  variantId: row.variant_id ?? null,
  productName: row.product_name,
  variantName: row.variant_name ?? null,
  sku: row.sku ?? null,
  quantity: row.quantity,
  unitPricePaise: row.unit_price_paise,
  lineSubtotalPaise: row.unit_price_paise * row.quantity,
  taxPercent: Number(row.tax_percent ?? 0),
  taxPaise: row.tax_paise ?? 0,
  lineTotalPaise: row.line_total_paise,
  isActive: row.is_active ?? true,
  replacedBySubstitutionId: row.replaced_by_substitution_id ?? null,
  // Set when the shop could not pack all of it: what the customer ordered.
  orderedQuantity: row.ordered_quantity ?? row.quantity,
  unavailableQuantity: row.ordered_quantity != null ? row.ordered_quantity - (row.is_active === false ? 0 : row.quantity) : 0,
});

function toSummary(row, { customer, itemCount }) {
  return {
    id: row.id,
    orderNumber: row.order_number,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status] ?? row.status,
    paymentStatus: row.payment_status,
    paymentMethod: row.payment_method ?? 'cash',
    fulfilmentMode: row.fulfilment_mode,
    allowedActions: allowedActions(row),
    customer: {
      id: row.customer_id,
      name: customer?.full_name ?? row.delivery_address?.recipientName ?? null,
      phone: row.delivery_address?.phone ?? customer?.phone ?? null,
    },
    customerNote: row.customer_note ?? null,
    cancellationReason: row.cancellation_reason ?? null,
    cancelledBy: row.cancelled_by ?? null,
    totals: {
      subtotalPaise: row.subtotal_paise,
      discountPaise: row.discount_paise,
      deliveryFeePaise: row.delivery_fee_paise,
      taxPaise: row.tax_paise,
      totalPaise: row.total_paise,
    },
    itemCount,
    // CPSE coins the customer used (migration 0052); the platform pays for the discount.
    coins: row.coins_redeemed > 0 ? { used: row.coins_redeemed, discountPaise: row.coin_discount_paise } : null,
    placedAt: row.placed_at,
    acceptedAt: row.accepted_at ?? null,
    completedAt: row.completed_at ?? null,
    cancelledAt: row.cancelled_at ?? null,
    updatedAt: row.updated_at,
  };
}

/** Customers and item counts for a set of orders, in two lookups. */
async function related(rows) {
  const orderIds = rows.map((row) => row.id);
  const customerIds = [...new Set(rows.map((row) => row.customer_id))];
  if (orderIds.length === 0) return { customers: new Map(), counts: new Map() };

  const [customers, items] = await Promise.all([
    supabaseAdmin.from('customers').select('id, full_name, phone').in('id', customerIds),
    supabaseAdmin.from('order_items').select('order_id').in('order_id', orderIds),
  ]);
  if (customers.error || items.error) throw internal('Could not load the orders.');

  const counts = new Map();
  for (const { order_id: id } of items.data ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);

  return {
    customers: new Map((customers.data ?? []).map((row) => [row.id, row])),
    counts,
  };
}

const summaryOf = (row, { customers, counts }) =>
  toSummary(row, { customer: customers.get(row.customer_id), itemCount: counts.get(row.id) ?? 0 });

// ── Reads ────────────────────────────────────────────────────────────────────

/** One of this store's orders, or 404 — another store's is no different from none. */
async function findStoreOrder(store, orderId) {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select(ORDER_COLUMNS)
    .eq('id', orderId)
    .eq('store_id', store.id)
    .maybeSingle();

  if (error) throw internal('Could not load the order.');
  if (!data) throw notFound('Order');
  return data;
}

/** `GET …/orders/:orderId` — the whole order, with its lines and history. */
export async function getOrder(store, orderId) {
  const row = await findStoreOrder(store, orderId);

  const [items, history, extra, refund, adjustments, substitutions, coinsBack] = await Promise.all([
    supabaseAdmin
      .from('order_items')
      .select('id, product_id, variant_id, product_name, variant_name, sku, quantity, unit_price_paise, tax_percent, tax_paise, line_total_paise, created_at, is_active, replaced_by_substitution_id, ordered_quantity, unavailable_at')
      .eq('order_id', row.id)
      .order('created_at', { ascending: true }),
    supabaseAdmin
      .from('order_status_history')
      .select('to_status, changed_by, note, created_at')
      .eq('order_id', row.id)
      .order('created_at', { ascending: true }),
    related([row]),
    refundViewForOrder(row.id),
    adjustmentRefundsForOrder(row.id),
    substitutionsForOrder(row.id),
    row.coins_redeemed > 0 ? coinsReturnedFor(row.id) : null,
  ]);
  if (items.error || history.error) throw internal('Could not load the order.');

  const summary = summaryOf(row, extra);
  return {
    ...summary,
    // Coins the customer got back for lines that were not packed (0062).
    ...(summary.coins && coinsBack ? { coins: { ...summary.coins, returned: coinsBack.coins, returnedDiscountPaise: coinsBack.discountPaise } } : {}),
    refund,
    refundAdjustments: adjustments,
    substitutions,
    substitutionPreference: row.substitution_preference ?? 'contact_me',
    deliveryAddress: row.delivery_address ?? null,
    items: (items.data ?? []).filter((item) => item.is_active !== false).map(toItem),
    // Inactive lines: replaced by a substitution, or not available at all.
    replacedItems: (items.data ?? []).filter((item) => item.is_active === false && item.replaced_by_substitution_id).map(toItem),
    unavailableItems: (items.data ?? []).filter((item) => item.is_active === false && !item.replaced_by_substitution_id && item.unavailable_at).map(toItem),
    itemsChangedAt: row.items_changed_at ?? null,
    canChangeItems: ['placed', 'accepted', 'preparing'].includes(row.status),
    history: (history.data ?? []).map((entry) => ({
      status: entry.to_status,
      changedBy: entry.changed_by,
      note: entry.note ?? null,
      at: entry.created_at,
    })),
  };
}

/**
 * `GET …/orders` — newest first. An order still waiting for online payment is
 * left out unless asked for by name: the merchant can do nothing with it yet.
 * `counts` is per status for the tab badges, under the same mode and dates.
 */
export async function listOrders(store, { status, fulfilmentMode, from, to, page, limit }) {
  const scoped = (columns, options) => {
    let query = supabaseAdmin.from('orders').select(columns, options).eq('store_id', store.id);
    if (fulfilmentMode) query = query.eq('fulfilment_mode', fulfilmentMode);
    if (from) query = query.gte('placed_at', new Date(from).toISOString());
    if (to) query = query.lte('placed_at', new Date(to).toISOString());
    return query;
  };

  let query = scoped(ORDER_COLUMNS, { count: 'exact' });
  query = status ? query.in('status', status) : query.neq('status', 'pending_payment');

  const start = (page - 1) * limit;
  const [{ data, count, error }, all] = await Promise.all([
    query.order('placed_at', { ascending: false }).range(start, start + limit - 1),
    scoped('status'),
  ]);
  if (error || all.error) throw internal('Could not load the orders.');

  const counts = Object.fromEntries(ORDER_STATUSES.map((name) => [name, 0]));
  for (const row of all.data ?? []) counts[row.status] += 1;

  const rows = data ?? [];
  const extra = await related(rows);
  return { orders: rows.map((row) => summaryOf(row, extra)), counts, total: count ?? rows.length };
}

// ── Actions ──────────────────────────────────────────────────────────────────

async function act(store, orderId, action, toStatus, { note = null, patch = {} } = {}) {
  const row = await findStoreOrder(store, orderId);
  assertAllowed(row, action);
  // While a CPSE rider or partner has the delivery, the delivery moves the
  // order (picked up → out for delivery, delivered → completed), not the shop.
  if (row.fulfilment_mode === 'delivery' && ['out_for_delivery', 'completed'].includes(toStatus)) {
    let open = null;
    try {
      const { openRequestFor } = await import('../delivery/delivery.service.js');
      open = await openRequestFor(row.id);
    } catch {
      open = null;
    }
    if (open) {
      throw new AppError(409, 'DELIVERY_IN_PROGRESS', 'A delivery rider is handling this order; it updates by itself. Cancel the delivery to deliver it yourself.');
    }
  }
  await transitionOrder(row, toStatus, { changedBy: 'store', note, patch });
  if (toStatus === 'preparing') {
    const { afterPreparing } = await import('../delivery/preference.service.js');
    await afterPreparing(store, row);
  }
  return getOrder(store, orderId);
}

/** `POST …/accept` — placed → accepted. */
export const acceptOrder = (store, orderId) =>
  act(store, orderId, 'accept', 'accepted', { patch: { accepted_at: new Date().toISOString() } });

/** `POST …/reject` — placed or accepted → rejected. The trigger returns the stock. */
export const rejectOrder = (store, orderId, { reason }) =>
  act(store, orderId, 'reject', 'rejected', {
    note: reason ?? null,
    patch: { rejected_at: new Date().toISOString(), cancellation_reason: reason ?? null },
  });

/** `POST …/status` — the steps in between, each only on its own fulfilment path. */
export const setOrderStatus = (store, orderId, { status }) => act(store, orderId, `status:${status}`, status);

/** `POST …/complete` — the stock leaves the shelf (migration 0030's trigger). */
export const completeOrder = (store, orderId) => act(store, orderId, 'complete', 'completed');

/** `POST …/cancel` — after accepting; a placed order is rejected instead. */
export const cancelOrder = (store, orderId, { reason }) =>
  act(store, orderId, 'cancel', 'cancelled', { note: reason, patch: { cancellation_reason: reason } });

// ── Items the shop cannot pack ───────────────────────────────────────────────

const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/**
 * `POST …/orders/:orderId/items/:itemId/unavailable` — the shop has none of
 * this line, or only `quantityLeft` of it. The order carries on with what
 * there is (mark_item_unavailable, migration 0049: stock hold released, bill
 * recomputed, a prepaid difference refunded at once) and the customer is told,
 * with the option to cancel the rest. If that was the last thing in the
 * order there is nothing to carry on with: it is rejected (not yet accepted)
 * or cancelled, and the customer is refunded in full the usual way.
 */
export async function markItemUnavailable(store, orderId, itemId, { quantityLeft = 0 }) {
  const row = await findStoreOrder(store, orderId);
  const { data: item, error: itemError } = await supabaseAdmin
    .from('order_items')
    .select('id, product_name, variant_name, quantity, is_active')
    .eq('id', itemId)
    .eq('order_id', row.id)
    .maybeSingle();
  if (itemError) throw internal('Could not load the order.');
  if (!item || item.is_active === false) throw notFound('Order item');

  const { data, error } = await supabaseAdmin.rpc('mark_item_unavailable', {
    p_store_id: store.id,
    p_order_id: row.id,
    p_item_id: item.id,
    p_quantity_left: quantityLeft,
  });
  if (error) {
    const message = error.message ?? '';
    if (message.includes('NOTHING_LEFT')) {
      const reason = 'None of the items in this order could be packed.';
      return row.status === 'placed' ? rejectOrder(store, row.id, { reason }) : cancelOrder(store, row.id, { reason });
    }
    if (message.includes('ORDER_LOCKED')) {
      throw conflict('Items can only be changed before the order is ready.', { status: row.status });
    }
    if (message.includes('BAD_QUANTITY')) {
      throw unprocessable('BAD_QUANTITY', `Enter how many you can pack: from 0 to ${item.quantity - 1}.`);
    }
    if (message.includes('ITEM_NOT_FOUND')) throw notFound('Order item');
    logger.error('mark_item_unavailable failed', { message });
    throw internal('Could not update the order.');
  }
  const result = Array.isArray(data) ? data[0] : data;

  // An online payment's difference goes back through the provider now.
  if (result?.refund_id) {
    const refund = (await refundsForOrder(row.id)).find((r) => r.id === result.refund_id);
    if (refund) await settleRefund(refund);
  }

  const name = `${item.product_name}${item.variant_name && item.variant_name !== 'Default' ? ` (${item.variant_name})` : ''}`;
  const what = quantityLeft === 0 ? `${name} is not available` : `Only ${quantityLeft} of ${item.quantity} × ${name} are available`;
  const refundNote = result?.refund_id ? ` ${rupees(result.previous_total_paise - result.total_paise)} is being refunded to you.` : '';
  await customerNotifications.emit(row.customer_id, {
    type: 'order_status_changed',
    title: `Order ${row.order_number}: ${what}`,
    body: `The shop is going ahead with the rest. New total ${rupees(result.total_paise)}.${refundNote} Don't want it without this? You can cancel the order.`,
    payload: { order_id: row.id, order_number: row.order_number, event: 'items_changed', item_id: item.id, quantity_left: quantityLeft },
  });

  return getOrder(store, row.id);
}
