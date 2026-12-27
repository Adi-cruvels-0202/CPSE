import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, internal, notFound, unprocessable, unauthorized } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { storeProofPhoto, signedDocumentUrl, removeDocument } from '../../lib/documentUpload.js';
import { distanceKm, mapsLink, travelMinutes } from '../../lib/geo.js';
import { transitionOrder } from '../orders/order.service.js';
import { emitToStore } from '../notifications/merchantNotification.service.js';
import { emit as emitToCustomer } from '../notifications/notification.service.js';
import { recordResult } from '../../lib/serviceHealth.js';
import { partner, EXTERNAL, ProviderUnavailable } from './providers/index.js';

/**
 * The delivery orchestrator (migration 0054).
 *
 * A shop asks for delivery on an accepted order. Every enabled option is
 * quoted — CPSE's own riders (if one is free nearby) and the partners — and
 * one is chosen by the admin's rule. Own fleet: the nearest free rider gets
 * an offer for a short time; a rejection or timeout moves it to the next
 * rider, and after the last attempt to the best partner. A partner is booked
 * with our request id as its reference, so a retry is never a second booking;
 * an unknown outcome waits for reconciliation and is never sent elsewhere.
 *
 * The delivery moves the order (decision D4): picked up → out for delivery,
 * delivered → completed — through transitionOrder, the order's only writer.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

export const OPEN = ['requested', 'searching', 'assigned', 'picked_up', 'in_transit'];
const ACTIVE_WITH_RIDER = ['assigned', 'picked_up', 'in_transit'];
const RANK = { requested: 0, searching: 0, assigned: 1, picked_up: 2, in_transit: 3, delivered: 4 };
const MAX_OTP_FAILURES = 5;
const RIDER_SEEN_WITHIN_MS = 10 * 60_000;
const LOST_BOOKING_GRACE_MS = 15 * 60_000;
// A booking call may still be waiting for the partner's answer this long after it started.
const BOOKING_SETTLE_MS = env.DELIVERY_PROVIDER_TIMEOUT_MS + 60_000;
const PARTNER_POLL_MS = 5 * 60_000;

export const STATUS_LABELS = {
  requested: 'Finding a delivery partner',
  searching: 'Finding a rider',
  assigned: 'Rider on the way to the shop',
  picked_up: 'Picked up',
  in_transit: 'On the way',
  delivered: 'Delivered',
  cancelled: 'Delivery cancelled',
  failed: 'Delivery could not be arranged',
};
export const PROVIDER_LABELS = { own_fleet: 'CPSE rider', rapido: 'Rapido', uber_direct: 'Uber Direct' };

const otp = () => String(crypto.randomInt(0, 10_000)).padStart(4, '0');
const num = (v) => (v === null || v === undefined ? null : Number(v));
export const maskPhone = (phone) => (phone ? `${'•'.repeat(Math.max(0, String(phone).length - 4))}${String(phone).slice(-4)}` : null);

// ── Settings ────────────────────────────────────────────────────────────────

export const toSettings = (row) => ({
  isActive: row.is_active,
  selection: row.selection,
  offerTimeoutSeconds: row.offer_timeout_seconds,
  maxOfferAttempts: row.max_offer_attempts,
  searchRadiusKm: Number(row.search_radius_km),
  avgSpeedKmph: Number(row.avg_speed_kmph),
  riderBasePaise: row.rider_base_paise,
  riderPerKmPaise: row.rider_per_km_paise,
  riderCancelPaise: row.rider_cancel_paise,
  proofPhotoRequired: Boolean(row.proof_photo_required),
  // Before migration 0059 the column is missing: one at a time, as before.
  maxActiveDeliveries: row.max_active_deliveries ?? 1,
  updatedAt: row.updated_at,
});

export async function settings() {
  const { data, error } = await supabaseAdmin.from('delivery_settings').select('*').eq('id', true).maybeSingle();
  fail(error, 'Could not load delivery settings.');
  if (data) return toSettings(data);
  const { data: created, error: insertError } = await supabaseAdmin.from('delivery_settings').upsert({ id: true }).select('*').single();
  fail(insertError, 'Could not load delivery settings.');
  return toSettings(created);
}

// Whole-number arithmetic on km to 2 decimals, so it matches the database's round() to the paisa.
export const riderPay = (km, s) => Math.round((s.riderBasePaise * 100 + s.riderPerKmPaise * Math.round((km ?? 0) * 100)) / 100);

// ── Reading ─────────────────────────────────────────────────────────────────

async function requestRow(id) {
  const { data, error } = await supabaseAdmin.from('delivery_requests').select('*').eq('id', id).maybeSingle();
  fail(error, 'Could not load the delivery.');
  if (!data) throw notFound('Delivery');
  return data;
}

/** The open request for an order, or null. Exported for the merchant order guard. */
export async function openRequestFor(orderId) {
  const { data, error } = await supabaseAdmin.from('delivery_requests').select('*').eq('order_id', orderId).in('status', OPEN).maybeSingle();
  fail(error, 'Could not load the delivery.');
  return data ?? null;
}

async function latestRequestFor(orderId) {
  const { data, error } = await supabaseAdmin
    .from('delivery_requests').select('*').eq('order_id', orderId).order('created_at', { ascending: false }).limit(1);
  fail(error, 'Could not load the delivery.');
  return data?.[0] ?? null;
}

async function timeline(requestId) {
  const { data } = await supabaseAdmin
    .from('delivery_status_history').select('to_status, source, note, provider_status, created_at').eq('request_id', requestId).order('created_at');
  return (data ?? []).map((h) => ({ status: h.to_status, label: STATUS_LABELS[h.to_status] ?? h.to_status, source: h.source, note: h.note ?? null, at: h.created_at }));
}

async function riderBrief(riderId) {
  if (!riderId) return null;
  const { data } = await supabaseAdmin.from('riders').select('id, full_name, phone, vehicle_type, vehicle_number').eq('id', riderId).maybeSingle();
  return data ? { id: data.id, name: data.full_name, phone: data.phone, vehicleType: data.vehicle_type, vehicleNumber: data.vehicle_number ?? null } : null;
}

/** Fields every view shares. */
function base(row) {
  return {
    id: row.id,
    orderId: row.order_id,
    storeId: row.store_id,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status] ?? row.status,
    provider: row.provider ?? null,
    providerLabel: row.provider ? PROVIDER_LABELS[row.provider] : null,
    distanceKm: num(row.distance_km),
    failureReason: row.failure_reason ?? null,
    cancelReason: row.cancel_reason ?? null,
    createdAt: row.created_at,
    assignedAt: row.assigned_at ?? null,
    pickedUpAt: row.picked_up_at ?? null,
    deliveredAt: row.delivered_at ?? null,
    // Proof-of-delivery photo (migration 0058): when it was taken; the image
    // itself is only ever handed out as a short-lived link.
    proofPhoto: row.proof_photo_at ? { takenAt: row.proof_photo_at } : null,
  };
}

async function riderFor(row) {
  if (row.rider_id) return riderBrief(row.rider_id);
  if (row.partner_rider_name || row.partner_rider_phone) return { id: null, name: row.partner_rider_name ?? null, phone: row.partner_rider_phone ?? null, vehicleType: null, vehicleNumber: null };
  return null;
}

export async function merchantView(row) {
  const rider = await riderFor(row);
  return {
    ...base(row),
    bookingRef: row.booking_ref ?? null,
    // The shop says this to the rider at pickup.
    pickupOtp: OPEN.includes(row.status) && row.status !== 'picked_up' && row.status !== 'in_transit' ? row.pickup_otp : null,
    rider,
    providerCostPaise: row.provider_cost_paise ?? null,
    timeline: await timeline(row.id),
  };
}

async function customerView(row) {
  const rider = await riderFor(row);
  return {
    ...base(row),
    // The customer says this to the rider at the door.
    dropOtp: ACTIVE_WITH_RIDER.includes(row.status) ? row.drop_otp : null,
    rider: rider ? { name: rider.name ? String(rider.name).split(' ')[0] : null, phone: maskPhone(rider.phone), vehicleType: rider.vehicleType } : null,
    timeline: await timeline(row.id),
  };
}

// ── Status changes ──────────────────────────────────────────────────────────

async function history(requestId, from, to, source, { note = null, providerStatus = null } = {}) {
  const { error } = await supabaseAdmin
    .from('delivery_status_history')
    .insert({ request_id: requestId, from_status: from, to_status: to, source, note, provider_status: providerStatus });
  if (error) logger.warn('could not record delivery history', { requestId, reason: error.message });
}

/**
 * Moves a request from the status we read to `to`, guarded so two writers can
 * never both move it. Returns the updated row, or null if it had moved on.
 */
async function setStatus(row, to, source, { note = null, providerStatus = null, patch = {} } = {}) {
  const stamp = { picked_up: 'picked_up_at', delivered: 'delivered_at', cancelled: 'cancelled_at', failed: 'failed_at', assigned: 'assigned_at' }[to];
  const { data, error } = await supabaseAdmin
    .from('delivery_requests')
    .update({ status: to, ...(stamp ? { [stamp]: new Date().toISOString() } : {}), ...patch })
    .eq('id', row.id)
    .eq('status', row.status)
    .select('*')
    .maybeSingle();
  // The database's backstop (migration 0058): the setting was switched on a moment ago.
  if (error?.code === '23514' && to === 'delivered') {
    throw unprocessable('PROOF_PHOTO_REQUIRED', 'Take a photo of the parcel at the door before entering the code.');
  }
  fail(error, 'Could not update the delivery.');
  if (!data) return null;
  await history(row.id, row.status, to, source, { note, providerStatus });
  await afterStatus(data, row.status);
  return data;
}

/** The order follows the delivery, and the shop and customer hear about it. */
async function afterStatus(row, from) {
  if (row.status === 'picked_up' || row.status === 'in_transit') await advanceOrder(row.order_id, 'out_for_delivery');
  if (row.status === 'delivered') await advanceOrder(row.order_id, 'completed');

  const order = await orderBrief(row.order_id);
  const tag = order?.order_number ?? 'an order';
  if (row.status === 'assigned') {
    const rider = await riderFor(row);
    void emitToStore(row.store_id, {
      type: 'delivery_update', title: `Rider assigned for ${tag}`,
      body: `${rider?.name ?? PROVIDER_LABELS[row.provider] ?? 'A rider'} is coming to pick it up. Pickup code ${row.pickup_otp}.`,
      payload: { order_id: row.order_id, delivery_id: row.id }, dedupeKey: `delivery:${row.id}:assigned:${row.rider_id ?? row.booking_ref ?? ''}`,
    });
    if (order?.customer_id) {
      void emitToCustomer(order.customer_id, {
        type: 'delivery_update', title: 'A rider is on the way to the shop',
        body: `Your delivery code is ${row.drop_otp}. Give it to the rider when your order arrives.`,
        payload: { order_id: row.order_id },
      }).catch(() => {});
    }
  }
  if (row.status === 'failed' && from !== 'failed') {
    void emitToStore(row.store_id, {
      type: 'delivery_update', title: `Delivery not arranged for ${tag}`,
      body: row.failure_reason ?? 'Try again, or deliver it with your own staff.',
      payload: { order_id: row.order_id, delivery_id: row.id }, dedupeKey: `delivery:${row.id}:failed`,
    });
  }
}

async function orderBrief(orderId) {
  const { data } = await supabaseAdmin.from('orders').select('id, order_number, customer_id, status, store_id').eq('id', orderId).maybeSingle();
  return data ?? null;
}

const ORDER_PATH = {
  out_for_delivery: { accepted: ['preparing', 'out_for_delivery'], preparing: ['out_for_delivery'] },
  completed: { accepted: ['preparing', 'out_for_delivery', 'completed'], preparing: ['out_for_delivery', 'completed'], out_for_delivery: ['completed'] },
};

/** Walks the order forward to `target`. Never throws: the delivery has already happened. */
async function advanceOrder(orderId, target) {
  try {
    const { data: row } = await supabaseAdmin.from('orders').select('*').eq('id', orderId).maybeSingle();
    if (!row) return;
    const steps = ORDER_PATH[target]?.[row.status] ?? [];
    let current = row;
    for (const next of steps) {
      current = await transitionOrder(current, next, { changedBy: 'delivery', note: next === 'completed' ? 'Delivered' : 'With the delivery rider' });
    }
  } catch (error) {
    logger.warn('delivery could not move the order', { orderId, target, reason: error?.message });
  }
}

// ── Requesting a delivery ───────────────────────────────────────────────────

/**
 * `POST /merchant/stores/:storeId/orders/:orderId/delivery`. Idempotent: an
 * open request for the order is returned as it is.
 */
export async function requestDelivery(store, orderId, { by = 'merchant' } = {}) {
  const s = await settings();
  if (!s.isActive) throw new AppError(409, 'DELIVERY_OFF', 'CPSE delivery is not available yet. Deliver this order with your own staff.');

  const { data: order, error } = await supabaseAdmin
    .from('orders').select('id, store_id, customer_id, order_number, status, fulfilment_mode, delivery_address, delivery_fee_paise')
    .eq('id', orderId).eq('store_id', store.id).maybeSingle();
  fail(error, 'Could not load the order.');
  if (!order) throw notFound('Order');
  if (order.fulfilment_mode !== 'delivery') throw conflict('This is a pickup order; the customer collects it.');
  if (!['accepted', 'preparing', 'out_for_delivery'].includes(order.status)) {
    throw conflict('Accept the order before asking for a delivery rider.');
  }

  const existing = await openRequestFor(order.id);
  if (existing) return { delivery: await merchantView(existing) };

  const { data: shop } = await supabaseAdmin.from('stores').select('latitude, longitude').eq('id', store.id).maybeSingle();
  if (shop?.latitude === null || shop?.latitude === undefined || shop?.longitude === null || shop?.longitude === undefined) {
    throw unprocessable('STORE_LOCATION_MISSING', "Add your shop's location in Store settings so a rider can find it.");
  }
  const drop = order.delivery_address ?? {};
  const km = distanceKm(shop.latitude, shop.longitude, drop.latitude, drop.longitude);

  const { data: created, error: insertError } = await supabaseAdmin
    .from('delivery_requests')
    .insert({
      order_id: order.id, store_id: store.id, status: 'requested', requested_by: by,
      pickup_lat: shop.latitude, pickup_lng: shop.longitude, drop_lat: drop.latitude ?? null, drop_lng: drop.longitude ?? null,
      distance_km: km, customer_fee_paise: order.delivery_fee_paise ?? 0, pickup_otp: otp(), drop_otp: otp(),
    })
    .select('*')
    .single();
  if (insertError?.code === '23505') return { delivery: await merchantView(await openRequestFor(order.id)) };
  fail(insertError, 'Could not request the delivery.');
  await history(created.id, null, 'requested', by);

  await dispatch(created);
  return { delivery: await merchantView(await requestRow(created.id)) };
}

const DEFAULT_PROVIDERS = [
  { code: 'own_fleet', name: 'CPSE riders', is_enabled: true, priority: 1 },
  { code: 'rapido', name: 'Rapido', is_enabled: false, priority: 2 },
  { code: 'uber_direct', name: 'Uber Direct', is_enabled: false, priority: 3 },
];

/** The three partner rows always exist (re-created if someone removed them). */
export async function ensureProviders() {
  const { data, error } = await supabaseAdmin.from('delivery_providers').select('code');
  fail(error, 'Could not load delivery partners.');
  const have = new Set((data ?? []).map((r) => r.code));
  const missing = DEFAULT_PROVIDERS.filter((p) => !have.has(p.code));
  if (missing.length) {
    const { error: insertError } = await supabaseAdmin.from('delivery_providers').insert(missing);
    if (insertError && insertError.code !== '23505') fail(insertError, 'Could not set up delivery partners.');
  }
}

async function enabledProviders() {
  await ensureProviders();
  const { data, error } = await supabaseAdmin.from('delivery_providers').select('*').eq('is_enabled', true).order('priority');
  fail(error, 'Could not load delivery partners.');
  return data ?? [];
}

const placeOf = (a) => {
  if (!a) return null;
  const lines = [a.line1, a.line2, a.landmark].map((l) => (l ?? '').trim()).filter(Boolean);
  return { lines, city: a.city ?? '', state: a.state ?? '', postalCode: a.postalCode ?? '', country: a.country || 'IN' };
};
const textOf = (place) => (place ? [...place.lines, place.city, place.postalCode].filter(Boolean).join(', ') : undefined);

/** The shop's address and the order's delivery address (its snapshot), for partners that need street addresses. */
async function placesOf(row) {
  const [{ data: store }, { data: order }] = await Promise.all([
    supabaseAdmin.from('stores').select('address_line1, address_line2, city, state, postal_code, country').eq('id', row.store_id).maybeSingle(),
    supabaseAdmin.from('orders').select('delivery_address').eq('id', row.order_id).maybeSingle(),
  ]);
  const pickup = store
    ? placeOf({ line1: store.address_line1, line2: store.address_line2, city: store.city, state: store.state, postalCode: store.postal_code, country: store.country })
    : null;
  return { pickup, drop: placeOf(order?.delivery_address) };
}

/** When this request last started booking a partner; re-books do not move it. */
async function bookingStartedAt(row) {
  const { data } = await supabaseAdmin.from('delivery_status_history').select('created_at')
    .eq('request_id', row.id).eq('to_status', 'requested').order('created_at', { ascending: false }).limit(1);
  return new Date(data?.[0]?.created_at ?? row.created_at).getTime();
}

/** True while a booking call started for this request may still be waiting for the partner. */
function bookingMayBeInFlight(row, now = new Date()) {
  const last = Math.max(...[row.updated_at, row.last_checked_at].filter(Boolean).map((t) => new Date(t).getTime()), 0);
  return now.getTime() - last < BOOKING_SETTLE_MS;
}

const pointsOf = (row, places = {}) => ({
  pickup: { lat: num(row.pickup_lat), lng: num(row.pickup_lng), address: textOf(places.pickup), place: places.pickup ?? null },
  drop: { lat: num(row.drop_lat), lng: num(row.drop_lng), address: textOf(places.drop), place: places.drop ?? null },
});

/** Quotes every enabled option (except `exclude`) and books the chosen one. */
async function dispatch(row, { exclude = [] } = {}) {
  const s = await settings();
  const options = [];
  let places = null;
  for (const p of await enabledProviders()) {
    if (exclude.includes(p.code)) continue;
    let q;
    if (p.code === 'own_fleet') {
      const riders = await candidateRiders(row, s);
      q = riders.length
        ? { serviceable: true, pricePaise: riderPay(num(row.distance_km), s), etaMinutes: travelMinutes((riders[0].km ?? 0) + (num(row.distance_km) ?? 0), s.avgSpeedKmph) }
        : { serviceable: false, reason: 'No CPSE rider is free nearby.' };
    } else {
      try {
        places ??= await placesOf(row);
        q = await partner(p.code).quote({ reference: row.id, ...pointsOf(row, places), distanceKm: num(row.distance_km) });
      } catch (error) {
        // Switched on in Admin but not usable here: no call was made, so count it.
        if (error?.code === 'DELIVERY_PROVIDER_UNAVAILABLE') {
          await recordResult({ kind: 'delivery_partner', subject: p.code, operation: 'quote', ok: false, error: error.message });
        }
        q = { serviceable: false, reason: error?.message ?? 'The partner did not answer.' };
      }
    }
    if (q.serviceable && p.max_cost_paise && q.pricePaise > p.max_cost_paise) q = { serviceable: false, reason: 'Above the cost limit.' };
    if (q.serviceable && p.max_eta_minutes && q.etaMinutes > p.max_eta_minutes) q = { serviceable: false, reason: 'Above the time limit.' };
    const { data: quoteRow } = await supabaseAdmin
      .from('delivery_quotes')
      .insert({ request_id: row.id, provider: p.code, serviceable: q.serviceable, price_paise: q.pricePaise ?? null, eta_minutes: q.etaMinutes ?? null, reason: q.reason ?? null })
      .select('id').single();
    options.push({ code: p.code, quoteId: quoteRow?.id, ...q });
  }

  const usable = options.filter((o) => o.serviceable);
  if (usable.length === 0) {
    const reason = exclude.includes('own_fleet')
      ? 'No rider took the delivery and no partner is available right now. Try again in a few minutes, or deliver it with your own staff.'
      : 'No delivery partner is available right now. Try again in a few minutes, or deliver it with your own staff.';
    await setStatus(row, 'failed', 'system', { note: reason, patch: { failure_reason: reason } });
    return;
  }

  let chosen;
  if (s.selection === 'own_fleet_first' && usable.some((o) => o.code === 'own_fleet')) chosen = usable.find((o) => o.code === 'own_fleet');
  else if (s.selection === 'fastest') chosen = [...usable].sort((a, b) => a.etaMinutes - b.etaMinutes)[0];
  else chosen = [...usable].filter((o) => o.code !== 'own_fleet' || s.selection !== 'own_fleet_first').sort((a, b) => a.pricePaise - b.pricePaise)[0] ?? usable[0];
  if (chosen.quoteId) await supabaseAdmin.from('delivery_quotes').update({ chosen: true }).eq('id', chosen.quoteId);

  if (chosen.code === 'own_fleet') {
    const searching = row.status === 'searching'
      ? row
      : await setStatus(row, 'searching', 'system', { note: 'Offering to the nearest free rider', patch: { provider: 'own_fleet' } });
    if (searching) await offerNext(searching.id);
    return;
  }
  await bookPartner(row, chosen);
}

async function bookPartner(row, chosen) {
  let current = row;
  if (row.status !== 'requested' || row.provider !== chosen.code) {
    const { data } = await supabaseAdmin
      .from('delivery_requests')
      .update({ status: 'requested', provider: chosen.code, provider_cost_paise: chosen.pricePaise ?? null, booking_ref: null })
      .eq('id', row.id).eq('status', row.status).select('*').maybeSingle();
    if (!data) return;
    if (row.status !== 'requested') await history(row.id, row.status, 'requested', 'system', { note: `Booking ${PROVIDER_LABELS[chosen.code]}` });
    current = data;
  }

  // Stamp the attempt: reconcile() leaves a booking alone while its answer may still come.
  const { data: stamped } = await supabaseAdmin.from('delivery_requests')
    .update({ last_checked_at: new Date().toISOString() }).eq('id', current.id).select('*').maybeSingle();
  if (stamped) current = stamped;

  const order = await orderBrief(row.order_id);
  const { data: shop } = await supabaseAdmin.from('stores').select('name, phone').eq('id', row.store_id).maybeSingle();
  const { data: providerRow } = await supabaseAdmin.from('delivery_providers').select('max_cost_paise').eq('code', chosen.code).maybeSingle();
  const { data: full } = await supabaseAdmin.from('orders').select('delivery_address').eq('id', row.order_id).maybeSingle();
  const drop = full?.delivery_address ?? {};
  try {
    const places = await placesOf(row);
    const result = await partner(chosen.code).book({
      reference: row.id, ...pointsOf(row, places), distanceKm: num(row.distance_km),
      // The partner's own id for the chosen quote (Uber books against it); absent on a re-book.
      quoteRef: chosen.quoteRef ?? null,
      // A partner that has to quote again (a re-book) must stay within the admin's limit.
      maxCostPaise: providerRow?.max_cost_paise ?? null,
      parcel: { description: `Order ${order?.order_number ?? ''}`.trim() },
      contacts: { pickup: { name: shop?.name ?? 'Shop', phone: shop?.phone ?? null }, drop: { name: drop.recipientName ?? 'Customer', phone: drop.phone ?? null } },
    });
    await applyPartnerUpdate(current, { ...result, source: 'provider' });
  } catch (error) {
    if (error instanceof ProviderUnavailable) {
      // Unknown outcome: hold. Reconciliation asks the partner by our reference.
      logger.warn('delivery booking outcome unknown; reconciliation will check', { requestId: row.id, provider: chosen.code, reason: error.message });
      return;
    }
    const reason = `${PROVIDER_LABELS[chosen.code]} could not take the booking. Try again, or deliver it with your own staff.`;
    await setStatus(current, 'failed', 'system', { note: error?.message ?? reason, patch: { failure_reason: reason } });
  }
}

/** Applies what a partner says (booking answer, status poll or webhook). Never moves backwards. */
/** Calls off a partner booking we must not keep (booked twice, or for a request already closed). */
async function cancelStray(row, bookingRef, why) {
  logger.error('calling off a partner booking we did not keep', { requestId: row.id, provider: row.provider, bookingRef, why });
  try {
    const { cancelled } = await partner(row.provider).cancel({ reference: row.id, bookingRef, reason: why });
    if (!cancelled) logger.error('partner would not cancel a stray booking — call them', { requestId: row.id, provider: row.provider, bookingRef });
  } catch (error) {
    logger.error('could not cancel a stray booking — call the partner', { requestId: row.id, provider: row.provider, bookingRef, reason: error?.message });
  }
}

async function applyPartnerUpdate(row, { bookingRef, providerStatus, status, rider, pricePaise, source = 'provider' }) {
  const partnerEnded = status === 'cancelled' || status === 'failed';
  if (bookingRef && row.booking_ref && row.booking_ref !== bookingRef) {
    // A second booking for one request: keep the first, call this one off.
    if (!partnerEnded) await cancelStray(row, bookingRef, 'A second booking for the same delivery.');
    return row;
  }
  if (bookingRef && !row.booking_ref) {
    // Claim the booking once; a concurrent answer may have claimed another.
    const { data: claimed } = await supabaseAdmin.from('delivery_requests')
      .update({ booking_ref: bookingRef, ...(Number.isInteger(pricePaise) ? { provider_cost_paise: pricePaise } : {}) })
      .eq('id', row.id).is('booking_ref', null).select('*').maybeSingle();
    if (claimed) {
      row = claimed;
    } else {
      const { data: fresh } = await supabaseAdmin.from('delivery_requests').select('*').eq('id', row.id).maybeSingle();
      if (fresh?.booking_ref && fresh.booking_ref !== bookingRef) {
        if (!partnerEnded) await cancelStray(fresh, bookingRef, 'A second booking for the same delivery.');
        return fresh;
      }
      row = fresh ?? row;
    }
    // The answer came after the request was closed (cancelled while the booking was on its way).
    if (['cancelled', 'failed'].includes(row.status) && !partnerEnded) {
      await cancelStray(row, bookingRef, 'The delivery was closed before the partner confirmed it.');
      return row;
    }
  }
  const patch = {
    last_checked_at: new Date().toISOString(),
    ...(providerStatus ? { provider_status: providerStatus } : {}),
    ...(rider?.name ? { partner_rider_name: rider.name } : {}),
    ...(rider?.phone ? { partner_rider_phone: rider.phone } : {}),
  };
  if (['delivered', 'cancelled', 'failed'].includes(row.status)) return row;

  let target = status;
  // The partner called it off (no courier): the shop can ask again.
  if (status === 'cancelled') target = 'failed';
  const moves = target && (target === 'failed' || (RANK[target] ?? -1) > (RANK[row.status] ?? -1));
  if (!moves) {
    const { data } = await supabaseAdmin.from('delivery_requests').update(patch).eq('id', row.id).select('*').maybeSingle();
    return data ?? row;
  }
  const failurePatch = target === 'failed'
    ? { failure_reason: `${PROVIDER_LABELS[row.provider] ?? 'The partner'} cancelled the delivery. Ask again, or deliver it with your own staff.` }
    : {};
  return (await setStatus(row, target, source, { providerStatus, patch: { ...patch, ...failurePatch } })) ?? row;
}

// ── Own fleet: offers ───────────────────────────────────────────────────────

/** Approved, online, recently seen, free riders near the pickup, nearest first, not yet offered this request. */
export async function candidateRiders(row, s) {
  const since = new Date(Date.now() - RIDER_SEEN_WITHIN_MS).toISOString();
  const { data: riders, error } = await supabaseAdmin
    .from('riders').select('id, full_name, last_lat, last_lng, last_seen_at')
    .eq('status', 'approved').eq('is_online', true).gte('last_seen_at', since);
  fail(error, 'Could not look for riders.');
  if (!riders?.length) return [];
  const ids = riders.map((r) => r.id);
  const [{ data: busy }, { data: tried }] = await Promise.all([
    supabaseAdmin.from('delivery_requests').select('rider_id').in('rider_id', ids).in('status', ACTIVE_WITH_RIDER),
    supabaseAdmin.from('delivery_assignments').select('rider_id').eq('request_id', row.id),
  ]);
  const load = new Map();
  for (const b of busy ?? []) load.set(b.rider_id, (load.get(b.rider_id) ?? 0) + 1);
  const full = [...load].filter(([, n]) => n >= s.maxActiveDeliveries).map(([id]) => id);
  const skip = new Set([...full, ...(tried ?? []).map((t) => t.rider_id)]);
  return riders
    .filter((r) => !skip.has(r.id))
    .map((r) => ({ ...r, km: distanceKm(r.last_lat, r.last_lng, row.pickup_lat, row.pickup_lng) }))
    .filter((r) => r.km !== null && r.km <= s.searchRadiusKm)
    .sort((a, b) => a.km - b.km);
}

/** Offers a searching request to the next rider, or hands it to a partner. */
export async function offerNext(requestId) {
  const row = await requestRow(requestId);
  if (row.status !== 'searching') return;
  const { data: live } = await supabaseAdmin.from('delivery_assignments').select('id').eq('request_id', row.id).in('status', ['offered', 'accepted']);
  if (live?.length) return;
  const s = await settings();
  const riders = row.offer_attempts < s.maxOfferAttempts ? await candidateRiders(row, s) : [];
  if (riders.length === 0) {
    await dispatch(row, { exclude: ['own_fleet'] });
    return;
  }
  const rider = riders[0];
  const { error } = await supabaseAdmin.from('delivery_assignments').insert({
    request_id: row.id, rider_id: rider.id, distance_km: rider.km,
    expires_at: new Date(Date.now() + s.offerTimeoutSeconds * 1000).toISOString(),
  });
  if (error?.code === '23505') return; // another worker made the offer
  fail(error, 'Could not offer the delivery.');
  await supabaseAdmin.from('delivery_requests').update({ offer_attempts: row.offer_attempts + 1 }).eq('id', row.id).eq('status', 'searching');
}

/** Job step: offers nobody answered in time move on to the next rider. */
export async function expireOffers(now = new Date()) {
  const { data, error } = await supabaseAdmin
    .from('delivery_assignments').select('id, request_id').eq('status', 'offered').lte('expires_at', now.toISOString()).limit(200);
  if (error) throw new Error(error.message);
  let expired = 0;
  for (const a of data ?? []) {
    const { data: done } = await supabaseAdmin
      .from('delivery_assignments').update({ status: 'expired', responded_at: now.toISOString() }).eq('id', a.id).eq('status', 'offered').select('id').maybeSingle();
    if (!done) continue;
    expired += 1;
    await offerNext(a.request_id);
  }
  return expired;
}

// ── Rider actions ───────────────────────────────────────────────────────────

export async function acceptOffer(rider, assignmentId) {
  const { data, error } = await supabaseAdmin.rpc('accept_delivery_offer', { p_assignment_id: assignmentId, p_rider_id: rider.id });
  fail(error, 'Could not accept the delivery.');
  const messages = {
    not_found: [404, 'NOT_FOUND', 'That offer was not found.'],
    not_offered: [409, 'OFFER_GONE', 'That offer is no longer open.'],
    expired: [409, 'OFFER_EXPIRED', 'That offer timed out and went to another rider.'],
    not_searching: [409, 'OFFER_GONE', 'That delivery is no longer looking for a rider.'],
    not_approved: [403, 'RIDER_NOT_APPROVED', 'Your rider account is not approved.'],
    busy: [409, 'RIDER_BUSY', 'You are carrying as many deliveries as allowed. Finish one first.'],
  };
  if (data !== 'accepted') {
    const [status, code, message] = messages[data] ?? [409, 'CONFLICT', 'Could not accept.'];
    throw new AppError(status, code, message);
  }
  const { data: a } = await supabaseAdmin.from('delivery_assignments').select('request_id').eq('id', assignmentId).single();
  const row = await requestRow(a.request_id);
  await afterStatus(row, 'searching');
  return row;
}

export async function rejectOffer(rider, assignmentId) {
  const { data, error } = await supabaseAdmin
    .from('delivery_assignments').update({ status: 'rejected', responded_at: new Date().toISOString() })
    .eq('id', assignmentId).eq('rider_id', rider.id).eq('status', 'offered').select('request_id').maybeSingle();
  fail(error, 'Could not decline the delivery.');
  if (!data) throw new AppError(409, 'OFFER_GONE', 'That offer is no longer open.');
  await offerNext(data.request_id);
}

async function riderRequest(rider, requestId) {
  const row = await requestRow(requestId);
  if (row.rider_id !== rider.id) throw notFound('Delivery');
  return row;
}

async function checkOtp(row, given, field) {
  if (row.otp_failures >= MAX_OTP_FAILURES) {
    throw new AppError(429, 'OTP_LOCKED', 'Too many wrong codes. Call CPSE support to continue this delivery.');
  }
  const expected = row[field];
  const ok = typeof given === 'string' && given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  if (!ok) {
    await supabaseAdmin.from('delivery_requests').update({ otp_failures: row.otp_failures + 1 }).eq('id', row.id);
    throw unprocessable('WRONG_OTP', field === 'pickup_otp' ? 'That pickup code is wrong. Ask the shop for the code on their screen.' : 'That code is wrong. Ask the customer for the code in their app.');
  }
}

export async function pickedUp(rider, requestId, { otp: given }) {
  const row = await riderRequest(rider, requestId);
  if (row.status !== 'assigned') throw conflict('This delivery is not waiting for pickup.');
  await checkOtp(row, given, 'pickup_otp');
  const moved = await setStatus(row, 'picked_up', 'rider', { patch: { otp_failures: 0 } });
  if (!moved) throw conflict('The delivery changed. Refresh and try again.');
  return moved;
}

/**
 * The rider's photo of the parcel at the door (migration 0058), taken before
 * the customer's code. A retake replaces the earlier photo.
 */
export async function uploadProofPhoto(rider, requestId, file) {
  const row = await riderRequest(rider, requestId);
  if (!['picked_up', 'in_transit'].includes(row.status)) throw conflict('Take the photo at the door, after pickup.');
  const stored = await storeProofPhoto(file, `deliveries/${row.id}`);
  const { data, error } = await supabaseAdmin
    .from('delivery_requests')
    .update({
      proof_photo_path: stored.storagePath, proof_photo_mime: stored.mimeType, proof_photo_bytes: stored.sizeBytes,
      proof_photo_sha256: stored.sha256, proof_photo_at: new Date().toISOString(),
    })
    .eq('id', row.id).eq('rider_id', rider.id).in('status', ['picked_up', 'in_transit'])
    .select('*').maybeSingle();
  if (error || !data) {
    await removeDocument(stored.storagePath);
    fail(error, 'Could not save the photo.');
    throw conflict('The delivery changed. Refresh and try again.');
  }
  if (row.proof_photo_path && row.proof_photo_path !== stored.storagePath) await removeDocument(row.proof_photo_path);
  return data;
}

export async function delivered(rider, requestId, { otp: given }) {
  const row = await riderRequest(rider, requestId);
  if (!['picked_up', 'in_transit'].includes(row.status)) throw conflict('Pick the order up first.');
  const s = await settings();
  // Before the code, so a missing photo never uses up a code attempt.
  if (s.proofPhotoRequired && !row.proof_photo_path) {
    throw unprocessable('PROOF_PHOTO_REQUIRED', 'Take a photo of the parcel at the door before entering the code.');
  }
  await checkOtp(row, given, 'drop_otp');
  const moved = await setStatus(row, 'delivered', 'rider');
  if (!moved) throw conflict('The delivery changed. Refresh and try again.');
  await postEarnings(moved, 'delivery', () => riderPay(num(moved.distance_km), s));
  return moved;
}

/**
 * The rider cannot carry on. Before pickup the delivery goes to the next
 * rider; after pickup it fails and the shop decides (cancel or ask again).
 */
export async function riderCannotDeliver(rider, requestId, { reason }) {
  const row = await riderRequest(rider, requestId);
  if (row.status === 'assigned') {
    await supabaseAdmin.from('delivery_assignments').update({ status: 'cancelled', responded_at: new Date().toISOString() })
      .eq('request_id', row.id).eq('rider_id', rider.id).eq('status', 'accepted');
    const back = await setStatus(row, 'searching', 'rider', { note: `Rider released it: ${reason}`, patch: { rider_id: null, assigned_at: null } });
    if (back) await offerNext(back.id);
    return back;
  }
  if (!['picked_up', 'in_transit'].includes(row.status)) throw conflict('This delivery is already finished.');
  const moved = await setStatus(row, 'failed', 'rider', { note: reason, patch: { failure_reason: `The rider could not deliver: ${reason}` } });
  if (moved) {
    const s = await settings();
    await postEarnings(moved, 'cancellation', () => s.riderCancelPaise);
  }
  return moved;
}

const MISSING_FUNCTION = new Set(['42883', 'PGRST202']);

/**
 * A rider's pay (and, from migration 0059, bonuses) for a finished or failed
 * delivery: written by the database in one locked step, never twice. A miss
 * here is picked up by repairRiderEarnings().
 */
async function postEarnings(row, kind, fallbackAmount) {
  const { error } = await supabaseAdmin.rpc('post_rider_earnings', { p_request_id: row.id, p_kind: kind });
  if (!error) return;
  if (!MISSING_FUNCTION.has(error.code)) {
    logger.error('could not record a rider earning', { requestId: row.id, kind, reason: error.message });
    return;
  }
  // Before migration 0059: pay only, as before.
  const { error: insertError } = await supabaseAdmin
    .from('rider_earnings').insert({ rider_id: row.rider_id, request_id: row.id, kind, amount_paise: fallbackAmount(), distance_km: row.distance_km });
  if (insertError && insertError.code !== '23505') logger.error('could not record a rider earning', { requestId: row.id, reason: insertError.message });
}

const REPAIR_WINDOW_MS = 7 * 86_400_000;

/**
 * Job: pay that should exist and does not (migration 0059): finished CPSE
 * deliveries with no pay line, trips owed cancellation pay, and the last half
 * hour's deliveries again for bonuses. The database picks them, oldest first;
 * posting is idempotent.
 */
export async function repairRiderEarnings({ now = new Date() } = {}) {
  const since = new Date(now.getTime() - REPAIR_WINDOW_MS).toISOString();
  const { data: todo, error } = await supabaseAdmin.rpc('rider_pay_to_repair', { p_since: since, p_limit: 200 });
  if (error) {
    if (MISSING_FUNCTION.has(error.code)) return { repaired: 0, skipped: 'needs migration 0059' };
    fail(error, 'Could not look for unpaid deliveries.');
  }
  let repaired = 0;
  for (const item of todo ?? []) {
    const { data: written, error: rpcError } = await supabaseAdmin.rpc('post_rider_earnings', { p_request_id: item.request_id, p_kind: item.kind });
    if (rpcError) {
      logger.error('could not repair a rider earning', { requestId: item.request_id, kind: item.kind, reason: rpcError.message });
      continue;
    }
    if (written > 0) repaired += 1;
  }
  return { repaired };
}

// ── Cancelling ──────────────────────────────────────────────────────────────

async function cancelRequest(row, { reason, source }) {
  if (!OPEN.includes(row.status)) return row;
  if (EXTERNAL.includes(row.provider) && row.status === 'requested' && !row.booking_ref && source !== 'admin' && bookingMayBeInFlight(row)) {
    throw new AppError(503, 'PARTNER_UNREACHABLE', `${PROVIDER_LABELS[row.provider]} is still confirming the booking. Try again in a minute.`);
  }
  if (EXTERNAL.includes(row.provider) && (row.booking_ref || row.status === 'requested')) {
    try {
      const { cancelled } = await partner(row.provider).cancel({ reference: row.id, bookingRef: row.booking_ref, reason });
      if (!cancelled && source === 'merchant') throw conflict(`${PROVIDER_LABELS[row.provider]} has already picked it up and cannot cancel now.`);
    } catch (error) {
      if (error instanceof AppError) throw error;
      // No answer is not "cancelled": a courier may still be on the way, and a
      // closed request would let the shop book a second one. Only an admin, who
      // can call the partner, may close it anyway. An ended order is tried again
      // by reconcile().
      if (source !== 'admin') {
        logger.warn('partner cancel failed; left open', { requestId: row.id, reason: error?.message });
        throw new AppError(503, 'PARTNER_UNREACHABLE', `${PROVIDER_LABELS[row.provider]} could not be reached, so the delivery is not cancelled yet. Try again in a few minutes, or ask CPSE support.`);
      }
      logger.warn('partner cancel failed; an admin closed it here', { requestId: row.id, reason: error?.message });
    }
  }
  await supabaseAdmin.from('delivery_assignments').update({ status: 'cancelled', responded_at: new Date().toISOString() })
    .eq('request_id', row.id).in('status', ['offered', 'accepted']);
  const moved = await setStatus(row, 'cancelled', source, { note: reason, patch: { cancel_reason: reason } });
  if (moved && row.rider_id && row.status === 'assigned') {
    const s = await settings();
    await postEarnings(moved, 'cancellation', () => s.riderCancelPaise);
  }
  return moved ?? row;
}

/** `POST …/orders/:orderId/delivery/cancel` — only before the rider has it. */
export async function merchantCancel(store, orderId, { reason }) {
  const row = await openRequestFor(orderId);
  if (!row || row.store_id !== store.id) throw notFound('Delivery');
  if (['picked_up', 'in_transit'].includes(row.status)) throw conflict('The rider already has the parcel. Call them, or CPSE support.');
  const done = await cancelRequest(row, { reason, source: 'merchant' });
  return { delivery: await merchantView(done) };
}

export async function adminCancel(admin, requestId, { reason }) {
  const row = await requestRow(requestId);
  if (!OPEN.includes(row.status)) throw conflict('This delivery is already finished.');
  return cancelRequest(row, { reason, source: 'admin' });
}

/** Called when an order is cancelled or rejected. Never throws. */
export async function afterOrderEnded(orderId) {
  try {
    const row = await openRequestFor(orderId);
    if (row) await cancelRequest(row, { reason: 'The order was cancelled.', source: 'system' });
  } catch (error) {
    logger.warn('could not cancel the delivery of an ended order; reconciliation will', { orderId, reason: error?.message });
  }
}

// ── Merchant and customer views ─────────────────────────────────────────────

export async function merchantDelivery(store, orderId) {
  const { data: order } = await supabaseAdmin.from('orders').select('id, status, fulfilment_mode').eq('id', orderId).eq('store_id', store.id).maybeSingle();
  if (!order) throw notFound('Order');
  const [s, preference] = await Promise.all([settings(), import('./preference.service.js').then((m) => m.preferenceOf(store.id))]);
  const row = await latestRequestFor(orderId);
  const open = row && OPEN.includes(row.status);
  return {
    delivery: row ? await merchantView(row) : null,
    canRequest: s.isActive && order.fulfilment_mode === 'delivery' && !open && ['accepted', 'preparing', 'out_for_delivery'].includes(order.status),
    deliveryOn: s.isActive,
    // The shop's saved choice (migration 0068): ask | cpse | own.
    preference,
  };
}

/** A short-lived link to a delivery's photo, or 404 when it has none. */
async function photoLink(row) {
  if (!row?.proof_photo_path) throw notFound('Photo');
  return signedDocumentUrl(row.proof_photo_path);
}

/** `GET …/orders/:orderId/delivery/proof-photo` — the shop's own order only. */
export async function merchantProofPhoto(store, orderId) {
  const { data: order } = await supabaseAdmin.from('orders').select('id').eq('id', orderId).eq('store_id', store.id).maybeSingle();
  if (!order) throw notFound('Order');
  return photoLink(await latestRequestFor(orderId));
}

/** `GET /orders/:orderId/delivery/proof-photo` — the customer's own order only. */
export async function customerProofPhoto(customerId, orderId) {
  const { data: order } = await supabaseAdmin.from('orders').select('id').eq('id', orderId).eq('customer_id', customerId).maybeSingle();
  if (!order) throw notFound('Order');
  return photoLink(await latestRequestFor(orderId));
}

/** `GET /admin/delivery/requests/:requestId/proof-photo` */
export async function adminProofPhoto(requestId) {
  return photoLink(await requestRow(requestId));
}

export async function customerDelivery(customerId, orderId) {
  const { data: order } = await supabaseAdmin.from('orders').select('id, fulfilment_mode').eq('id', orderId).eq('customer_id', customerId).maybeSingle();
  if (!order) throw notFound('Order');
  const row = await latestRequestFor(orderId);
  return { delivery: row ? await customerView(row) : null };
}

/** For the rider: where to go, who to call, and the parcel. */
export async function riderView(row) {
  const [{ data: shop }, { data: order }] = await Promise.all([
    supabaseAdmin.from('stores').select('name, phone, address_line1, city').eq('id', row.store_id).maybeSingle(),
    supabaseAdmin.from('orders').select('order_number, delivery_address, payment_method, payment_status, total_paise').eq('id', row.order_id).maybeSingle(),
  ]);
  const drop = order?.delivery_address ?? {};
  const s = await settings();
  const showDrop = ['assigned', 'picked_up', 'in_transit', 'delivered'].includes(row.status);
  return {
    ...base(row),
    orderNumber: order?.order_number ?? null,
    pickup: { name: shop?.name ?? null, phone: shop?.phone ?? null, address: [shop?.address_line1, shop?.city].filter(Boolean).join(', ') || null, mapsUrl: mapsLink(row.pickup_lat, row.pickup_lng) },
    drop: showDrop
      ? {
          name: drop.recipientName ?? null, phone: drop.phone ?? null,
          address: [drop.line1, drop.line2, drop.landmark, drop.city].filter(Boolean).join(', ') || null,
          mapsUrl: mapsLink(row.drop_lat, row.drop_lng),
        }
      : { area: drop.city ?? null },
    // Cash to collect at the door, if the customer pays on delivery.
    collectCashPaise: order?.payment_method === 'cash' && order?.payment_status !== 'paid' ? order?.total_paise ?? null : null,
    payPaise: riderPay(num(row.distance_km), s),
    proofPhotoRequired: s.proofPhotoRequired,
  };
}

// ── Webhooks ────────────────────────────────────────────────────────────────

export async function handleWebhook(code, { rawBody, headers, body }) {
  if (!EXTERNAL.includes(code)) throw notFound('Webhook');
  const adapter = partner(code);
  const valid = adapter.verifyWebhook({ rawBody, headers });
  const parsed = valid ? adapter.parseWebhook(body) : { eventId: String(body?.eventId ?? body?.id ?? '') };
  if (!parsed.eventId) throw unprocessable('VALIDATION_FAILED', 'The event has no id.');

  const { data: event, error } = await supabaseAdmin
    .from('delivery_webhook_events')
    .insert({ provider: code, event_id: parsed.eventId, signature_valid: valid, payload: body ?? {} })
    .select('id').single();
  if (error?.code === '23505') return { received: true, duplicate: true };
  fail(error, 'Could not record the event.');
  if (!valid) throw unauthorized('Bad signature.');

  let row = null;
  if (parsed.reference) {
    const { data } = await supabaseAdmin.from('delivery_requests').select('*').eq('id', parsed.reference).eq('provider', code).maybeSingle();
    row = data;
  }
  if (!row && parsed.bookingRef) {
    const { data } = await supabaseAdmin.from('delivery_requests').select('*').eq('provider', code).eq('booking_ref', parsed.bookingRef).maybeSingle();
    row = data;
  }
  let note = null;
  if (row) await applyPartnerUpdate(row, { ...parsed, source: 'provider' });
  else note = 'No matching delivery.';
  await supabaseAdmin.from('delivery_webhook_events').update({ processed_at: new Date().toISOString(), error: note }).eq('id', event.id);
  return { received: true };
}

// ── Reconciliation ──────────────────────────────────────────────────────────

/** Job `delivery-reconciliation`: settles everything a lost answer or a crash left open. */
export async function reconcile({ now = new Date() } = {}) {
  const summary = { offersExpired: 0, bookingsFound: 0, rebooked: 0, failed: 0, polled: 0, cancelledForEndedOrders: 0, reoffered: 0 };
  summary.offersExpired = await expireOffers(now);

  const { data: open, error } = await supabaseAdmin.from('delivery_requests').select('*').in('status', OPEN).order('created_at').limit(200);
  if (error) throw new Error(error.message);
  const orderIds = [...new Set((open ?? []).map((r) => r.order_id))];
  const { data: orders } = orderIds.length ? await supabaseAdmin.from('orders').select('id, status').in('id', orderIds) : { data: [] };
  const orderStatus = new Map((orders ?? []).map((o) => [o.id, o.status]));

  for (const row of open ?? []) {
    try {
      if (['cancelled', 'rejected'].includes(orderStatus.get(row.order_id))) {
        await cancelRequest(row, { reason: 'The order was cancelled.', source: 'system' });
        summary.cancelledForEndedOrders += 1;
        continue;
      }
      if (row.status === 'searching') {
        const { data: live } = await supabaseAdmin.from('delivery_assignments').select('id').eq('request_id', row.id).in('status', ['offered', 'accepted']);
        if (!live?.length) {
          await offerNext(row.id);
          summary.reoffered += 1;
        }
        continue;
      }
      if (!EXTERNAL.includes(row.provider)) continue;

      if (row.status === 'requested' && !row.booking_ref) {
        // The first booking call may still be waiting for its answer: never book alongside it.
        if (bookingMayBeInFlight(row, now)) continue;
        // A booking whose answer was lost: ask by our reference, never book elsewhere.
        const answer = await partner(row.provider).status({ reference: row.id, bookingRef: null });
        if (answer.found) {
          await applyPartnerUpdate(row, answer);
          summary.bookingsFound += 1;
        } else if (now - (await bookingStartedAt(row)) < LOST_BOOKING_GRACE_MS) {
          // Book again only with a partner that treats our reference as the same booking;
          // with any other, keep asking until the grace period ends (never a second courier).
          if (partner(row.provider).rebookSafe !== false) {
            const quote = { code: row.provider, pricePaise: row.provider_cost_paise };
            await bookPartner(row, quote);
            summary.rebooked += 1;
          }
        } else {
          const reason = `${PROVIDER_LABELS[row.provider]} never confirmed the booking. Ask again, or deliver it with your own staff.`;
          await setStatus(row, 'failed', 'system', { note: reason, patch: { failure_reason: reason } });
          summary.failed += 1;
        }
        continue;
      }
      if (!row.last_checked_at || now - new Date(row.last_checked_at) >= PARTNER_POLL_MS) {
        const answer = await partner(row.provider).status({ reference: row.id, bookingRef: row.booking_ref });
        if (answer.found) await applyPartnerUpdate(row, answer);
        else await supabaseAdmin.from('delivery_requests').update({ last_checked_at: now.toISOString() }).eq('id', row.id);
        summary.polled += 1;
      }
    } catch (err) {
      logger.warn('delivery reconciliation step failed', { requestId: row.id, reason: err?.message });
    }
  }
  return summary;
}
