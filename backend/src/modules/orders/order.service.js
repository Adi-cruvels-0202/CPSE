import { coinsForOrder, coinsReturnedFor } from '../rewards/rewards.service.js';
import { supabaseAdmin } from '../../lib/supabase.js';
import { env } from '../../config/env.js';
import { internal, notFound, conflict, unprocessable } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { buildQuote, assertQuotePlaceable, groupCoinsBlocker, addressSnapshot, storeSnapshot } from '../checkout/checkout.service.js';
import { toPublicAddress } from '../addresses/address.service.js';
import { addItem, getCart } from '../cart/cart.service.js';
import { findActiveStoreById } from '../stores/store.service.js';
import * as notifications from '../notifications/notification.service.js';
import { emitToStore } from '../notifications/merchantNotification.service.js';
import * as refunds from '../refunds/refund.service.js';
import { COUPON_REASON_MESSAGES } from '../benefits/benefits.service.js';
import { substitutionsForOrder } from '../substitutions/substitution.service.js';
import {
  STATUS_LABELS,
  canCustomerCancel,
  canTransition,
  isTerminal,
  timelineFor,
} from './order.state.js';

/**
 * Orders — checklist 7.4 – 7.9 and 8.1 – 8.9.
 *
 * Creation is one call to the `create_order` Postgres function (migrations
 * 0020, 0030): order, items, first history entry, payment intent, stock
 * reservation and cart checkout all commit together or not at all. Ending an
 * order — cancelled, rejected, completed — releases or fulfils that
 * reservation in a trigger on orders.status, so nothing here has to. This module's job is
 * everything around that — pricing through the shared quote, idempotency,
 * mapping the function's errors to customer-facing ones, and every read.
 *
 * Ownership (8.9): `customer_id` comes from the verified JWT and is part of
 * every filter, so another customer's order is a 404.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

const ORDER_COLUMNS = `
  id, order_number, store_id, customer_id, checkout_group_id, fulfilment_mode, status, payment_status,
  payment_method, cancelled_by, coupon_code, loyalty_points_redeemed, substitution_preference, address_id, delivery_address, store_snapshot,
  subtotal_paise, discount_paise, delivery_fee_paise, tax_paise, total_paise,
  customer_note, cancellation_reason, idempotency_key,
  placed_at, completed_at, cancelled_at, created_at, updated_at, items_changed_at, coins_redeemed, coin_discount_paise
`;

const ORDER_ITEM_COLUMNS = `
  id, order_id, product_id, variant_id, product_name, variant_name, sku, image_url,
  unit_price_paise, quantity, tax_percent, tax_paise, line_total_paise, created_at,
  offer_id, list_unit_price_paise, discount_paise, is_active, replaced_by_substitution_id,
  ordered_quantity, unavailable_at
`;

// ── Creation ────────────────────────────────────────────────────────────────

/**
 * Checklist 7.4 – 7.9. The quote (6.7) is the only source of prices, so the
 * total written here is the one the customer was shown.
 */
export async function createOrder(customerId, input, { idempotencyKey = null } = {}) {
  // Checklist 7.5. Checked BEFORE anything is priced, because the first
  // attempt already emptied the cart: a client retrying after a network
  // timeout would otherwise be told its cart is empty instead of being handed
  // back the order it successfully placed. The same check inside create_order
  // remains, to close the window where two retries arrive together.
  if (idempotencyKey) {
    const existing = await findOrderByIdempotencyKey(customerId, idempotencyKey);
    if (existing) return { order: await getOrder(customerId, existing.id), replayed: true };
  }

  const quote = await buildQuote(customerId, input);

  // Checklist 7.4: the same blockers that grey out the checkout button refuse
  // the write, for a client that skipped quoting.
  assertQuotePlaceable(quote);

  const { store, address, lines, totals, benefits } = quote._internal;

  // The customer agreed to a number; if the basket repriced since, they are
  // asked again rather than charged the new one.
  if (input.expectedTotalPaise !== undefined && input.expectedTotalPaise !== totals.totalPaise) {
    throw unprocessable(
      'TOTAL_CHANGED',
      'The total has changed since you last saw it. Please review your order.',
      { expectedTotalPaise: input.expectedTotalPaise, totalPaise: totals.totalPaise },
    );
  }

  const isOnline = input.paymentMethod === 'online';
  const isKhata = input.paymentMethod === 'khata';

  // The store chooses what it takes (MERCHANT_RULES S-16). Checked here rather
  // than in the quote because the quote is priced before a method is chosen.
  // Khata is the store's switch plus a credit limit on this customer's account,
  // which create_order checks under the account's lock.
  const accepted = isKhata ? store.khata_enabled : isOnline ? store.accepts_online : store.accepts_cash;
  if (!accepted) {
    throw unprocessable(
      'PAYMENT_METHOD_UNAVAILABLE',
      isKhata
        ? `${store.name} does not offer khata at checkout.`
        : isOnline
          ? `${store.name} does not take online payment.`
          : `${store.name} does not take cash.`,
      { accepts: { cash: store.accepts_cash, online: store.accepts_online, khata: Boolean(store.khata_enabled) } },
    );
  }

  const payload = {
    customer_id: customerId,
    store_id: store.id,
    cart_id: quote.cartId,
    fulfilment_mode: input.fulfilmentMode,
    // Checklist 7.13: an online order is NOT placed until the provider
    // confirms it; a cash order is placed the moment it is submitted.
    status: isOnline ? 'pending_payment' : 'placed',
    payment_status: 'pending',
    payment_method: input.paymentMethod,
    address_id: address?.id ?? null,
    // Checklist 7.7: snapshots, so history survives a merchant edit or a
    // deleted address (D11).
    delivery_address: address ? addressSnapshot(address) : null,
    store_snapshot: storeSnapshot(store),
    subtotal_paise: totals.subtotalPaise,
    discount_paise: totals.discountPaise,
    delivery_fee_paise: totals.deliveryFeePaise,
    tax_paise: totals.taxPaise,
    total_paise: totals.totalPaise,
    customer_note: input.customerNote ?? null,
    idempotency_key: idempotencyKey,
    substitution_preference: input.substitutionPreference ?? (await preferredSubstitution(customerId)),
    coupon: benefits?.couponRow
      ? {
          coupon_id: benefits.couponRow.id,
          code: benefits.couponRow.code,
          discount_paise: benefits.coupon.discountPaise,
          waived_delivery_paise: benefits.coupon.waivedDeliveryPaise,
        }
      : null,
    loyalty: benefits?.loyalty?.pointsUsed
      ? { points: benefits.loyalty.pointsUsed, discount_paise: benefits.loyalty.discountPaise }
      : null,
    history_note: isOnline ? 'Awaiting online payment' : 'Order placed',
    items: lines.map((line) => ({
      product_id: line.productId,
      variant_id: line.variantId,
      product_name: line.name,
      variant_name: line.variantName,
      sku: line.sku,
      image_url: line.imageUrl,
      unit_price_paise: line.unitPricePaise,
      quantity: line.quantity,
      // Snapshotted, so changing a product's rate never rewrites this bill (D-4).
      tax_percent: line.taxPercent,
      tax_paise: line.taxPaise,
      line_total_paise: line.lineTotalPaise,
      offer_id: line.offer?.id ?? null,
      list_unit_price_paise: line.listUnitPricePaise ?? null,
      discount_paise: line.discountPaise ?? 0,
      coin_discount_paise: line.coinDiscountPaise ?? 0,
    })),
    payment: isOnline
      ? { provider: env.PAYMENT_PROVIDER ?? 'mock', amount_paise: totals.totalPaise, currency: 'INR', status: 'pending' }
      : null,
  };

  // With coins, the order and the coins are taken in one transaction (0052).
  const coins = quote._internal.coins;
  const { data, error } = coins?.coinsUsed > 0
    ? await retryOnLockClash(() => supabaseAdmin.rpc('create_order_with_coins', { payload, p_coins: coins.coinsUsed, p_coin_discount_paise: coins.discountPaise }))
    : await retryOnLockClash(() => supabaseAdmin.rpc('create_order', { payload }));

  if (error) throw translateCreateError(error);

  // Checklist 7.5. A replay returns the original order untouched — same id,
  // same number, no second charge and no second stock reservation.
  const result = Array.isArray(data) ? data[0] : data;
  const order = await getOrder(customerId, result.order_id);
  const replayed = Boolean(result.replayed);

  // Checklist 9.3. Only the first attempt is news; a replay must not produce a
  // second notification for one order. A cash order is already placed, so it is
  // announced now; an online one waits for the payment to confirm, which the
  // payment notification and the placed transition cover.
  if (!replayed && !isOnline) {
    await notifications.notifyOrderPlaced({
      id: order.id,
      order_number: order.orderNumber,
      store_id: store.id,
      customer_id: customerId,
    });
    await notifyStoreOfNewOrder(order);
  }

  return { order, replayed };
}

/** Creates one merchant-owned order per shop, grouped under a single customer checkout. */
export async function createCheckoutGroup(customerId, input, { idempotencyKey }) {
  const { data: existing, error: lookupError } = await supabaseAdmin
    .from('checkout_groups').select('id').eq('customer_id', customerId)
    .eq('idempotency_key', idempotencyKey).maybeSingle();
  fail(lookupError, 'Could not check for a duplicate checkout.');
  if (existing) return { group: await getCheckoutGroup(customerId, existing.id), replayed: true };

  const quotes = await Promise.all(input.shops.map((shop) => buildQuote(customerId, {
    storeId: shop.storeId,
    fulfilmentMode: shop.fulfilmentMode,
    ...(shop.fulfilmentMode === 'delivery' && input.addressId ? { addressId: input.addressId } : {}),
    ...(shop.couponCode ? { couponCode: shop.couponCode } : {}),
    ...(shop.redeemPoints ? { redeemPoints: shop.redeemPoints } : {}),
    ...(shop.redeemCoins ? { redeemCoins: shop.redeemCoins } : {}),
  })));
  const coinBlocker = await groupCoinsBlocker(customerId, quotes);
  if (coinBlocker) throw unprocessable(coinBlocker.code, coinBlocker.message);
  for (let index = 0; index < quotes.length; index += 1) {
    assertQuotePlaceable(quotes[index]);
    if (quotes[index]._internal.totals.totalPaise !== input.shops[index].expectedTotalPaise) {
      throw unprocessable('TOTAL_CHANGED', `${quotes[index]._internal.store.name}’s total changed. Review the checkout again.`);
    }
  }
  const totalPaise = quotes.reduce((sum, quote) => sum + quote._internal.totals.totalPaise, 0);
  if (totalPaise !== input.expectedTotalPaise) {
    throw unprocessable('TOTAL_CHANGED', 'The combined total changed. Review the checkout again.', { totalPaise });
  }

  const orders = [];
  for (let index = 0; index < quotes.length; index += 1) {
    const quote = quotes[index];
    const { store, address, lines, totals } = quote._internal;
    const accepted = input.paymentMethod === 'online' ? store.accepts_online : store.accepts_cash;
    if (!accepted) throw unprocessable('PAYMENT_METHOD_UNAVAILABLE', `${store.name} does not accept ${input.paymentMethod} for this checkout.`);
    const shortKey = `${idempotencyKey.slice(0, 120)}:${store.id}`;
    const benefits = quote._internal.benefits;
    orders.push({ order: {
      customer_id: customerId,
      store_id: store.id,
      cart_id: quote.cartId,
      fulfilment_mode: input.shops[index].fulfilmentMode,
      status: input.paymentMethod === 'online' ? 'pending_payment' : 'placed',
      payment_status: 'pending',
      payment_method: input.paymentMethod,
      address_id: address?.id ?? null,
      delivery_address: address ? addressSnapshot(address) : null,
      store_snapshot: storeSnapshot(store),
      subtotal_paise: totals.subtotalPaise,
      discount_paise: totals.discountPaise,
      delivery_fee_paise: totals.deliveryFeePaise,
      tax_paise: totals.taxPaise,
      total_paise: totals.totalPaise,
      customer_note: input.customerNote ?? null,
      idempotency_key: shortKey,
      substitution_preference: input.substitutionPreference ?? (await preferredSubstitution(customerId)),
      coupon: benefits?.couponRow ? {
        coupon_id: benefits.couponRow.id,
        code: benefits.couponRow.code,
        discount_paise: benefits.coupon.discountPaise,
        waived_delivery_paise: benefits.coupon.waivedDeliveryPaise,
      } : null,
      loyalty: benefits?.loyalty?.pointsUsed ? {
        points: benefits.loyalty.pointsUsed,
        discount_paise: benefits.loyalty.discountPaise,
      } : null,
      history_note: input.paymentMethod === 'online' ? 'Awaiting combined checkout payment' : 'Order placed',
      items: lines.map((line) => ({
        product_id: line.productId, variant_id: line.variantId, product_name: line.name,
        variant_name: line.variantName, sku: line.sku, image_url: line.imageUrl,
        unit_price_paise: line.unitPricePaise, quantity: line.quantity,
        tax_percent: line.taxPercent, tax_paise: line.taxPaise, line_total_paise: line.lineTotalPaise,
        offer_id: line.offer?.id ?? null, list_unit_price_paise: line.listUnitPricePaise ?? null,
        discount_paise: line.discountPaise ?? 0,
        coin_discount_paise: line.coinDiscountPaise ?? 0,
      })),
      // Group RPC adds the one parent payment after every child order commits.
      payment: null,
    } });
  }

  const groupPayload = {
    customer_id: customerId, idempotency_key: idempotencyKey,
    payment_method: input.paymentMethod, total_paise: totalPaise,
    provider: env.PAYMENT_PROVIDER ?? 'mock', orders,
  };
  // Coins on any shop: orders and coins in one transaction (0052).
  const coinsByShop = quotes
    .filter((quote) => quote._internal.coins?.coinsUsed > 0)
    .map((quote) => ({ store_id: quote._internal.store.id, coins: quote._internal.coins.coinsUsed, discount_paise: quote._internal.coins.discountPaise }));
  const { data, error } = coinsByShop.length
    ? await retryOnLockClash(() => supabaseAdmin.rpc('create_checkout_group_with_coins', { payload: groupPayload, p_coins: coinsByShop }))
    : await retryOnLockClash(() => supabaseAdmin.rpc('create_checkout_group', { payload: groupPayload }));
  if (error) throw translateCreateError(error);
  const result = Array.isArray(data) ? data[0] : data;
  const group = await getCheckoutGroup(customerId, result.checkout_group_id);
  if (!result.replayed && input.paymentMethod === 'cash') {
    for (const order of group.orders) {
      await notifications.notifyOrderPlaced({ id: order.id, order_number: order.orderNumber, store_id: order.storeId, customer_id: customerId });
      await notifyStoreOfNewOrder(order);
    }
  }
  return { group, replayed: Boolean(result.replayed) };
}

export async function getCheckoutGroup(customerId, groupId) {
  const { data: group, error: groupError } = await supabaseAdmin.from('checkout_groups')
    .select('id, customer_id, payment_method, total_paise, created_at')
    .eq('id', groupId).eq('customer_id', customerId).maybeSingle();
  fail(groupError, 'Could not load the checkout.');
  if (!group) throw notFound('Checkout');
  const { data: rows, error } = await supabaseAdmin.from('orders').select(ORDER_COLUMNS)
    .eq('checkout_group_id', groupId).eq('customer_id', customerId).order('created_at');
  fail(error, 'Could not load shop orders.');
  const counts = await itemCounts((rows ?? []).map((row) => row.id));
  return {
    id: group.id,
    totalPaise: group.total_paise,
    paymentMethod: group.payment_method,
    createdAt: group.created_at,
    orders: (rows ?? []).map((row) => ({ ...toOrderSummary(row, counts.get(row.id) ?? 0), storeId: row.store_id })),
  };
}

async function preferredSubstitution(customerId) {
  const { data } = await supabaseAdmin.from('customers').select('preferred_substitution').eq('id', customerId).maybeSingle();
  return data?.preferred_substitution ?? 'contact_me';
}

/** The store's inbox hears about an order the moment it can act on it. */
export function notifyStoreOfNewOrder(order) {
  return emitToStore(order.storeId, {
    type: 'order_placed',
    title: `New order ${order.orderNumber}`,
    body: `${order.itemCount} item${order.itemCount === 1 ? '' : 's'} · ${order.fulfilmentMode === 'delivery' ? 'Delivery' : 'Pickup'}`,
    payload: { order_id: order.id, order_number: order.orderNumber },
    dedupeKey: `order_placed:${order.id}`,
  });
}

/**
 * The Postgres function raises for the one thing the quote cannot rule out:
 * an item that sold out between the quote and the commit. Everything else is
 * a genuine failure and must not be dressed up as a customer error.
 */
/**
 * Two checkouts that lock the same rows in a different order (a shop's stock,
 * a coupon, a coupon campaign) can deadlock; Postgres aborts one, and its
 * whole transaction rolls back. Trying once more is safe: the functions are
 * idempotent by key and nothing of the first try was kept.
 */
const LOCK_CLASH = new Set(['40P01', '40001']);
async function retryOnLockClash(run) {
  const first = await run();
  if (!first.error || !LOCK_CLASH.has(first.error.code)) return first;
  return run();
}

function translateCreateError(error) {
  const message = error.message ?? '';
  if (LOCK_CLASH.has(error.code)) {
    return conflict('Many people are checking out right now. Please try again in a moment.', { reason: 'busy' });
  }

  if (message.includes('ITEM_UNAVAILABLE:')) {
    const name = message.split('ITEM_UNAVAILABLE:')[1]?.split('\n')[0]?.trim() || 'An item';
    return unprocessable(
      'ITEM_UNAVAILABLE',
      `${name} sold out while you were checking out. Please review your cart.`,
    );
  }

  if (message.includes('OFFER_ENDED:')) {
    const name = message.split('OFFER_ENDED:')[1]?.split('\n')[0]?.trim() || 'An item';
    return unprocessable('OFFER_ENDED', `The offer on ${name} has just ended. Please review the new price.`);
  }
  if (message.includes('COUPON_INVALID:')) {
    const reason = message.split('COUPON_INVALID:')[1]?.split(/\s/)[0];
    return unprocessable('COUPON_INVALID', COUPON_REASON_MESSAGES[reason] ?? 'That coupon can no longer be used.', { reason });
  }
  if (message.includes('INSUFFICIENT_COINS')) {
    return unprocessable('INSUFFICIENT_COINS', 'Your CPSE coins changed — another order may have used them. Please review your order.');
  }
  if (message.includes('REDEMPTION_SUSPENDED')) {
    return unprocessable('COINS_UNAVAILABLE', 'Using coins is paused on your account. Contact CPSE support.');
  }
  if (message.includes('INSUFFICIENT_POINTS')) {
    return unprocessable('INSUFFICIENT_POINTS', 'Your points balance has changed. Please review your order.');
  }
  if (message.includes('KHATA_LIMIT_EXCEEDED')) {
    const available = Number(message.split('KHATA_LIMIT_EXCEEDED:')[1]?.split(/\D/)[0] ?? 0);
    return unprocessable(
      'KHATA_LIMIT_EXCEEDED',
      'This order is more than the credit the store has given you. Pay another way, or ask the store to raise your limit.',
      { availablePaise: available },
    );
  }
  if (message.includes('KHATA_UNAVAILABLE')) {
    return unprocessable('KHATA_UNAVAILABLE', 'You do not have khata credit at this store yet. Ask the store to set it up.');
  }

  // A duplicate Idempotency-Key that raced past the function's own check.
  if (error.code === '23505' && message.includes('idempotency')) {
    return conflict('This order has already been submitted.');
  }

  logger.error('create_order failed', { code: error.code, message });
  return internal('Could not place your order.');
}

// ── Reads ───────────────────────────────────────────────────────────────────

/** Checklist 7.5. The unique index this reads is (customer_id, idempotency_key). */
export async function findOrderByIdempotencyKey(customerId, idempotencyKey) {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('id, order_number, status')
    .eq('customer_id', customerId)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();

  fail(error, 'Could not check for a duplicate order.');
  return data ?? null;
}

/** Checklist 8.9. The ownership filter, in one place. */
export async function findOwnedOrder(customerId, orderId) {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select(ORDER_COLUMNS)
    .eq('id', orderId)
    .eq('customer_id', customerId)
    .maybeSingle();

  fail(error, 'Could not load the order.');
  if (!data) throw notFound('Order');
  return data;
}

async function listOrderItems(orderId) {
  const { data, error } = await supabaseAdmin
    .from('order_items')
    .select(ORDER_ITEM_COLUMNS)
    .eq('order_id', orderId)
    .order('created_at', { ascending: true });

  fail(error, 'Could not load the order items.');
  return data ?? [];
}

async function listStatusHistory(orderId) {
  const { data, error } = await supabaseAdmin
    .from('order_status_history')
    .select('id, order_id, from_status, to_status, note, changed_by, created_at')
    .eq('order_id', orderId)
    .order('created_at', { ascending: true });

  fail(error, 'Could not load the order history.');
  return data ?? [];
}

async function latestPayment(orderId) {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .select('id, order_id, checkout_group_id, parent_payment_id, provider, provider_ref, amount_paise, currency, status, failure_reason, paid_at, created_at')
    .eq('order_id', orderId)
    .order('created_at', { ascending: false })
    .limit(1);

  fail(error, 'Could not load the payment.');
  const payment = (data ?? [])[0] ?? null;
  if (payment?.parent_payment_id) {
    const { data: parent, error: parentError } = await supabaseAdmin.from('payments')
      .select('provider_ref').eq('id', payment.parent_payment_id).maybeSingle();
    fail(parentError, 'Could not load the combined payment reference.');
    return { ...payment, provider_ref: parent?.provider_ref ?? payment.provider_ref };
  }
  return payment;
}

export const toPublicOrderItem = (row) => ({
  id: row.id,
  productId: row.product_id ?? null,
  variantId: row.variant_id ?? null,
  // The snapshot, not a live lookup — this is what the customer actually bought.
  name: row.product_name,
  variantName: row.variant_name ?? null,
  sku: row.sku ?? null,
  imageUrl: row.image_url ?? null,
  unitPricePaise: row.unit_price_paise,
  quantity: row.quantity,
  lineSubtotalPaise: row.unit_price_paise * row.quantity,
  taxPercent: Number(row.tax_percent ?? 0),
  taxPaise: row.tax_paise ?? 0,
  // Tax included (MERCHANT_RULES O-16).
  lineTotalPaise: row.line_total_paise,
  // Priced by a local offer: what it would otherwise have cost.
  offerId: row.offer_id ?? null,
  listUnitPricePaise: row.list_unit_price_paise ?? null,
  // This line's share of the order's coupon/points discount.
  discountPaise: row.discount_paise ?? 0,
  // false: replaced by an approved substitution; kept so the bill shows it.
  isActive: row.is_active ?? true,
  replacedBySubstitutionId: row.replaced_by_substitution_id ?? null,
  // The shop could not pack all of it (migration 0049): what was ordered.
  orderedQuantity: row.ordered_quantity ?? row.quantity,
  notAvailable: Boolean(row.unavailable_at),
});

/** Never exposes the raw gateway payload or anything resembling a credential. */
export const toPublicPayment = (row) =>
  row
    ? {
        id: row.id,
        provider: row.provider,
        providerRef: row.provider_ref ?? null,
        amountPaise: row.amount_paise,
        currency: row.currency,
        status: row.status,
        failureReason: row.failure_reason ?? null,
        paidAt: row.paid_at ?? null,
      }
    : null;

/** The list-row shape: enough for an order-history card, nothing more. */
export function toOrderSummary(row, itemCount = null) {
  return {
    id: row.id,
    orderNumber: row.order_number,
    storeId: row.store_id,
    storeName: row.store_snapshot?.name ?? null,
    fulfilmentMode: row.fulfilment_mode,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status] ?? row.status,
    paymentStatus: row.payment_status,
    paymentMethod: row.payment_method ?? 'cash',
    checkoutGroupId: row.checkout_group_id ?? null,
    totalPaise: row.total_paise,
    itemCount,
    placedAt: row.placed_at,
    completedAt: row.completed_at ?? null,
    cancelledAt: row.cancelled_at ?? null,
    isCancellable: canCustomerCancel(row.status, { itemsChanged: Boolean(row.items_changed_at) }),
  };
}

/**
 * Roadmap §5 P5 "Refund/cancellation handling": the rule, said before the
 * customer acts, with what would happen to their money.
 */
export function cancellationPolicy(row, payment) {
  const cancellable = canCustomerCancel(row.status, { itemsChanged: Boolean(row.items_changed_at) });
  const paid = payment?.status === 'paid' || row.payment_status === 'paid';
  return {
    isCancellable: cancellable,
    rule: 'You can cancel until the store starts preparing your order. After that, call the store.',
    refundOnCancelPaise: cancellable && paid ? row.total_paise : 0,
    refundMethod: !paid
      ? null
      : row.payment_method === 'khata'
        ? 'khata_credit'
        : row.payment_method === 'cash'
          ? 'cash'
          : 'provider',
  };
}

/** Checklist 8.2 + 8.5 */
export function toOrderDetail(row, { items, history, payment, refund = null, adjustments = [], substitutions = [] }) {
  return {
    ...toOrderSummary(row, items.filter((item) => item.is_active !== false).length),
    items: items.filter((item) => item.is_active !== false).map(toPublicOrderItem),
    replacedItems: items.filter((item) => item.is_active === false && item.replaced_by_substitution_id).map(toPublicOrderItem),
    // Lines the shop had none of; partly packed lines stay in items with orderedQuantity.
    unavailableItems: items.filter((item) => item.is_active === false && !item.replaced_by_substitution_id && item.unavailable_at).map(toPublicOrderItem),
    itemsChangedAt: row.items_changed_at ?? null,
    substitutions,
    refundAdjustments: adjustments,
    totals: {
      subtotalPaise: row.subtotal_paise,
      discountPaise: row.discount_paise,
      deliveryFeePaise: row.delivery_fee_paise,
      taxPaise: row.tax_paise,
      totalPaise: row.total_paise,
    },
    // Checklist 8.5: a pickup order shows where to collect from; a delivery
    // order shows where it is going and what the delivery cost.
    fulfilment:
      row.fulfilment_mode === 'delivery'
        ? {
            mode: 'delivery',
            address: row.delivery_address ?? null,
            deliveryFeePaise: row.delivery_fee_paise,
          }
        : { mode: 'pickup', pickupFrom: row.store_snapshot ?? null },
    store: row.store_snapshot ?? null,
    payment: toPublicPayment(payment),
    checkoutGroup: row.checkoutGroup ?? null,
    refund,
    benefits: {
      couponCode: row.coupon_code ?? null,
      loyaltyPointsRedeemed: row.loyalty_points_redeemed ?? 0,
    },
    substitutionPreference: row.substitution_preference ?? 'contact_me',
    cancellation: cancellationPolicy(row, payment),
    customerNote: row.customer_note ?? null,
    cancellationReason: row.cancellation_reason ?? null,
    cancelledBy: row.cancelled_by ?? null,
    timeline: buildTimeline(row, history),
    isCancellable: canCustomerCancel(row.status, { itemsChanged: Boolean(row.items_changed_at) }),
  };
}

/**
 * Checklist 8.2. The steps this order will pass through, each marked with when
 * it happened — so the client renders one progress strip instead of stitching
 * the happy path together from a list of past events.
 */
export function buildTimeline(row, history) {
  const reachedAt = new Map(history.map((entry) => [entry.to_status, entry.created_at]));

  const steps = timelineFor(row.fulfilment_mode).map((status) => ({
    status,
    label: STATUS_LABELS[status],
    reachedAt: reachedAt.get(status) ?? null,
    isCurrent: row.status === status,
  }));

  // A cancelled, rejected or payment-pending order is not on the happy path,
  // so its state is appended rather than pretended away.
  if (!steps.some((step) => step.isCurrent)) {
    steps.push({
      status: row.status,
      label: STATUS_LABELS[row.status],
      reachedAt: reachedAt.get(row.status) ?? row.updated_at,
      isCurrent: true,
    });
  }

  return {
    steps,
    history: history.map((entry) => ({
      fromStatus: entry.from_status ?? null,
      toStatus: entry.to_status,
      label: STATUS_LABELS[entry.to_status] ?? entry.to_status,
      note: entry.note ?? null,
      changedBy: entry.changed_by,
      at: entry.created_at,
    })),
  };
}

/** Checklist 8.1 */
export async function listOrders(customerId, { status, storeId, page, limit }) {
  let query = supabaseAdmin
    .from('orders')
    .select(ORDER_COLUMNS, { count: 'exact' })
    .eq('customer_id', customerId);

  if (status) query = query.eq('status', status);
  if (storeId) query = query.eq('store_id', storeId);

  const from = (page - 1) * limit;
  const { data, count, error } = await query
    .order('placed_at', { ascending: false })
    .range(from, from + limit - 1);

  fail(error, 'Could not load your orders.');

  const rows = data ?? [];
  const counts = await itemCounts(rows.map((row) => row.id));

  return {
    orders: rows.map((row) => toOrderSummary(row, counts.get(row.id) ?? 0)),
    total: count ?? rows.length,
  };
}

async function itemCounts(orderIds) {
  if (orderIds.length === 0) return new Map();

  const { data, error } = await supabaseAdmin
    .from('order_items')
    .select('order_id')
    .in('order_id', orderIds);

  fail(error, 'Could not load the order items.');

  const counts = new Map();
  for (const row of data ?? []) counts.set(row.order_id, (counts.get(row.order_id) ?? 0) + 1);
  return counts;
}

/** Checklist 8.2 */
export async function getOrder(customerId, orderId) {
  const row = await findOwnedOrder(customerId, orderId);

  const [items, history, payment, refund, adjustments, substitutions, coins, returned] = await Promise.all([
    listOrderItems(row.id),
    listStatusHistory(row.id),
    latestPayment(row.id),
    refunds.refundViewForOrder(row.id),
    refunds.adjustmentRefundsForOrder(row.id),
    substitutionsForOrder(row.id),
    coinsForOrder(row.id),
    row.coins_redeemed > 0 ? coinsReturnedFor(row.id) : null,
  ]);

  if (row.checkout_group_id) {
    const group = await getCheckoutGroup(customerId, row.checkout_group_id);
    row.checkoutGroup = { ...group, orderCount: group.orders.length };
  }

  // CPSE coins this order earned (migration 0050), used (0052), and got back
  // for lines the shop could not pack (0062).
  const used = row.coins_redeemed > 0
    ? { used: row.coins_redeemed, usedDiscountPaise: row.coin_discount_paise,
      ...(returned ? { returned: returned.coins, returnedDiscountPaise: returned.discountPaise } : {}) }
    : {};
  const coinInfo = coins || row.coins_redeemed > 0 ? { earned: coins?.earned ?? 0, reversed: coins?.reversed ?? 0, ...used } : null;
  return { ...toOrderDetail(row, { items, history, payment, refund, adjustments, substitutions }), coins: coinInfo };
}

// ── Transitions ─────────────────────────────────────────────────────────────

/**
 * Checklist 8.3. The single writer of `orders.status`. Every caller — the
 * customer cancelling, a payment confirmation, the test-only merchant
 * endpoint — goes through here, so an illegal transition is impossible to make
 * by accident and the audit trail can never be skipped.
 */
export async function transitionOrder(orderRow, toStatus, { changedBy, note = null, patch = {} }) {
  // Read once, up front. Everything below — the optimistic guard, the history
  // row and the notification — must describe the state we validated against,
  // not whatever `orderRow` holds after the update.
  const fromStatus = orderRow.status;

  if (!canTransition(fromStatus, toStatus)) {
    throw conflict(
      `An order that is ${STATUS_LABELS[fromStatus]?.toLowerCase() ?? fromStatus} cannot become ${
        STATUS_LABELS[toStatus]?.toLowerCase() ?? toStatus
      }.`,
      { from: fromStatus, to: toStatus },
    );
  }

  const timestamps = {};
  const ends = toStatus === 'cancelled' || toStatus === 'rejected';
  if (toStatus === 'completed') timestamps.completed_at = new Date().toISOString();
  if (ends) {
    timestamps.cancelled_at = new Date().toISOString();
    // Read by the refund trigger (0038) in this same statement.
    timestamps.cancelled_by = changedBy;
  }

  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ status: toStatus, ...timestamps, ...patch })
    .eq('id', orderRow.id)
    // Guards against two writers racing: the row must still be in the state we
    // validated against.
    .eq('status', fromStatus)
    .select(ORDER_COLUMNS)
    .maybeSingle();

  fail(error, 'Could not update the order.');
  if (!data) throw conflict('The order changed while you were updating it. Please try again.');

  const { error: historyError } = await supabaseAdmin.from('order_status_history').insert({
    order_id: orderRow.id,
    from_status: fromStatus,
    to_status: toStatus,
    changed_by: changedBy,
    note,
  });

  fail(historyError, 'Could not record the order history.');

  // Checklist 9.3. This is the only writer of `orders.status`, so emitting here
  // means every status change is notified exactly once, whoever caused it — the
  // customer cancelling, a payment confirming, or the merchant advancing it.
  // A failed notification is logged, never thrown: the order has already moved.
  await notifications.notifyOrderStatus(
    {
      id: orderRow.id,
      order_number: orderRow.order_number ?? data.order_number,
      store_id: orderRow.store_id ?? data.store_id,
      customer_id: orderRow.customer_id ?? data.customer_id,
      status: fromStatus,
    },
    toStatus,
    { note },
  );

  // A paid order that ended has a refund opened by the trigger; send it on.
  if (ends) await refunds.afterOrderEnded(orderRow.id);
  // ...and a delivery booked for it is called off (never throws; the
  // delivery reconciliation job catches anything missed).
  if (ends && (orderRow.fulfilment_mode ?? data.fulfilment_mode) === 'delivery') {
    try {
      const { afterOrderEnded } = await import('../delivery/delivery.service.js');
      await afterOrderEnded(orderRow.id);
    } catch (error) {
      logger.warn('could not call off the delivery of an ended order', { orderId: orderRow.id, reason: error?.message });
    }
  }

  return data;
}

/**
 * Checklist 8.4. Only from a state the customer is allowed to leave; anything
 * later is the merchant's decision, because the goods may already be packed.
 */
export async function cancelOrder(customerId, orderId, reason) {
  const row = await findOwnedOrder(customerId, orderId);

  if (isTerminal(row.status)) {
    throw conflict(`This order is already ${STATUS_LABELS[row.status].toLowerCase()}.`);
  }
  if (!canCustomerCancel(row.status, { itemsChanged: Boolean(row.items_changed_at) })) {
    throw conflict(
      'This order is already being prepared. Please call the store to cancel it.',
      { status: row.status },
    );
  }

  if (row.checkout_group_id && row.status === 'pending_payment') {
    const { data: groupRows, error } = await supabaseAdmin.from('orders').select(ORDER_COLUMNS)
      .eq('checkout_group_id', row.checkout_group_id);
    fail(error, 'Could not cancel the combined checkout.');
    for (const child of groupRows ?? []) {
      if (child.status === 'pending_payment') await transitionOrder(child, 'cancelled', {
        changedBy: 'customer', note: reason ?? 'Combined checkout cancelled',
        patch: { cancellation_reason: reason ?? null, payment_status: 'cancelled' },
      });
    }
    // Keep an online parent intent open for a possible late provider callback.
    // If money arrives after this cancellation, the payment handler can refund
    // every cancelled child order instead of silently discarding the capture.
  } else {
    await transitionOrder(row, 'cancelled', {
      changedBy: 'customer',
      note: reason ?? null,
      patch: { cancellation_reason: reason ?? null },
    });
  }

  return getOrder(customerId, orderId);
}

/** Checklist 8.6. The receipt is derived from the order, never recalculated. */
export async function getReceipt(customerId, orderId) {
  const order = await getOrder(customerId, orderId);

  return {
    orderNumber: order.orderNumber,
    placedAt: order.placedAt,
    status: order.status,
    store: order.store,
    customerNote: order.customerNote,
    fulfilment: order.fulfilment,
    billedTo:
      order.fulfilment.mode === 'delivery' ? order.fulfilment.address : (order.store ?? null),
    lines: order.items,
    totals: order.totals,
    payment: {
      method: order.paymentMethod,
      status: order.paymentStatus,
      reference: order.paymentMethod === 'online' ? (order.payment?.providerRef ?? null) : null,
      paidAt: order.payment?.paidAt ?? null,
    },
    // A cancelled, paid order's receipt says where the money went.
    refund: order.refund
      ? {
          status: order.refund.status,
          statusLabel: order.refund.statusLabel,
          amountPaise: order.refund.amountPaise,
          method: order.refund.method,
          reference: order.refund.reference,
          refundedAt: order.refund.refundedAt,
        }
      : null,
    // GST is itemised on every line (D-4), but this is still not a tax invoice:
    // no GSTIN is collected for the store or the customer.
    isTaxInvoice: false,
  };
}

/**
 * Checklist 8.7. Rebuilds the cart from a past order and reports what could
 * not be added, rather than refusing the whole reorder because one product is
 * gone. Items are added one at a time through the normal cart path, so every
 * stock and availability rule applies exactly as it would to a fresh add.
 */
const removedItem = (name) => ({
  name,
  code: 'PRODUCT_REMOVED',
  message: `${name} is no longer sold by this store.`,
});

export async function reorder(customerId, orderId) {
  const row = await findOwnedOrder(customerId, orderId);
  // A store that has closed down cannot be reordered from at all.
  await findActiveStoreById(row.store_id);

  const items = (await listOrderItems(row.id)).filter((item) => item.is_active !== false);
  const unavailable = [];

  for (const item of items) {
    if (!item.product_id) {
      unavailable.push({ ...removedItem(item.product_name) });
      continue;
    }

    try {
      await addItem(customerId, {
        storeId: row.store_id,
        productId: item.product_id,
        variantId: item.variant_id ?? null,
        quantity: item.quantity,
      });
    } catch (error) {
      // An expected refusal — sold out, withdrawn, a variant retired — is part
      // of the reorder's report. Anything else is a real failure.
      if (!error.isOperational || error.statusCode >= 500) throw error;
      // A deleted product reaches here as a bare 404. Reported as a removed
      // item, because "Resource was not found" means nothing to a customer
      // looking at their own past order.
      unavailable.push(
        error.code === 'NOT_FOUND'
          ? removedItem(item.product_name)
          : { name: item.product_name, code: error.code, message: error.message },
      );
    }
  }

  return {
    storeId: row.store_id,
    cart: await getCart(customerId, row.store_id),
    unavailableItems: unavailable,
    // True only when the whole order made it back into the cart.
    isComplete: unavailable.length === 0,
  };
}
