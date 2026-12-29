import { supabaseAdmin } from '../../lib/supabase.js';
import { internal, unprocessable } from '../../lib/errors.js';
import { distanceKm } from '../../lib/geo.js';
import { paiseToRupees, toCsv } from '../../lib/csv.js';
import { indiaDayBounds } from './incentives.service.js';
import { PROVIDER_LABELS } from './delivery.service.js';

/**
 * Admin → Delivery → Reports (spec §1.8): performance by partner, zone and
 * day, failure and cancellation reasons, and a CSV of the rows. Read-only.
 *
 * Deliveries are counted by when they were asked for (India dates). A zone is
 * the one whose circle holds the pickup point (the nearest centre if several
 * do). Money stays in separate figures, never netted:
 *   customerFeePaise      the order's delivery fee, once per order (on its
 *                         last request in the range), 0 for cancelled or
 *                         rejected orders;
 *   partnerCostPaise      partners' quoted price for trips they delivered;
 *   partnerCostAtRiskPaise quoted price of partner trips that were booked but
 *                         failed or were cancelled (returns, late cancels):
 *                         the partner may still charge for them;
 *   riderPayPaise         CPSE riders' pay and bonuses tied to these
 *                         deliveries (a daily target sits on the delivery
 *                         that reached it);
 *   riderAdjustmentsPaise (totals only) pay corrections made in the range,
 *                         which belong to no delivery.
 * Quotes are what CPSE expected to pay; partners' invoices are not stored yet.
 * The CSV carries no customer names, phones or addresses; long digit runs in
 * typed reasons are masked.
 */

const MAX_DAYS = 92;
const MAX_ROWS = 20_000;
const PAGE = 1000;
const CHUNK = 200;
const FINISHED = ['delivered', 'failed', 'cancelled'];
const MONEY = ['customerFeePaise', 'partnerCostPaise', 'partnerCostAtRiskPaise', 'riderPayPaise', 'riderAdjustmentsPaise'];
const SOURCE_LABELS = { merchant: 'Shop', rider: 'Rider', provider: 'Partner', admin: 'CPSE admin', system: 'System' };

const fail = (error, message) => {
  if (error) throw internal(message);
};
const chunks = (list) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));
const minutesBetween = (a, b) => (a && b ? (new Date(b) - new Date(a)) / 60_000 : null);
const average = (list) => (list.length ? Math.round(list.reduce((s, v) => s + v, 0) / list.length) : null);
const istDate = (at) => new Date(new Date(at).getTime() + 330 * 60_000).toISOString().slice(0, 10);

const realDate = (d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

export function checkRange(from, to) {
  if (!realDate(from) || !realDate(to)) throw unprocessable('INVALID_RANGE', 'That is not a real date.');
  if (to < from) throw unprocessable('INVALID_RANGE', 'The end date is before the start date.');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > MAX_DAYS) throw unprocessable('INVALID_RANGE', `Choose at most ${MAX_DAYS} days.`);
  return { start: indiaDayBounds(from).from, end: indiaDayBounds(to).to };
}

/** Every delivery request in the range (with the filters), paged past the API's row cap. */
async function loadRequests({ from, to, provider }) {
  const { start, end } = checkRange(from, to);
  const rows = [];
  // Pages until an empty one (whatever the API's row cap is); one row past the limit says there are more.
  for (let offset = 0; offset <= MAX_ROWS; offset += PAGE) {
    let query = supabaseAdmin
      .from('delivery_requests')
      .select('id, order_id, store_id, status, provider, rider_id, booking_ref, pickup_lat, pickup_lng, distance_km, customer_fee_paise, provider_cost_paise, failure_reason, cancel_reason, created_at, picked_up_at, delivered_at, cancelled_at, failed_at')
      .gte('created_at', start).lt('created_at', end)
      .order('created_at').order('id')
      .range(offset, offset + PAGE - 1);
    if (provider) query = query.eq('provider', provider);
    const { data, error } = await query;
    fail(error, 'Could not load deliveries for the report.');
    if (!data?.length) break;
    rows.push(...data);
  }
  return rows.length > MAX_ROWS ? { rows: rows.slice(0, MAX_ROWS), truncated: true } : { rows, truncated: false };
}

async function inChunks(table, columns, key, ids, extra = (q) => q) {
  const out = [];
  for (const part of chunks([...new Set(ids.filter(Boolean))])) {
    const { data, error } = await extra(supabaseAdmin.from(table).select(columns).in(key, part));
    fail(error, 'Could not load the report.');
    out.push(...(data ?? []));
  }
  return out;
}

function zoneFor(row, zones) {
  let best = null;
  for (const z of zones) {
    const km = distanceKm(row.pickup_lat, row.pickup_lng, z.centre_lat, z.centre_lng);
    if (km !== null && km <= Number(z.radius_km) && (!best || km < best.km)) best = { zone: z, km };
  }
  return best?.zone ?? null;
}

/** Rows with their zone, shop, who stopped them and the riders' pay. */
async function enrich(filters) {
  const [{ rows, truncated }, { data: zones, error: zoneError }] = await Promise.all([
    loadRequests(filters),
    supabaseAdmin.from('delivery_zones').select('id, name, centre_lat, centre_lng, radius_km'),
  ]);
  fail(zoneError, 'Could not load zones.');
  const ids = rows.map((r) => r.id);
  const stopped = rows.filter((r) => r.status === 'failed' || r.status === 'cancelled').map((r) => r.id);
  const [stores, earnings, history, orders] = await Promise.all([
    inChunks('stores', 'id, name', 'id', rows.map((r) => r.store_id)),
    inChunks('rider_earnings', 'request_id, amount_paise', 'request_id', rows.filter((r) => r.rider_id || r.provider === 'own_fleet').map((r) => r.id)),
    inChunks('delivery_status_history', 'request_id, to_status, source, created_at', 'request_id', stopped, (q) => q.in('to_status', ['failed', 'cancelled'])),
    inChunks('orders', 'id, order_number, status', 'id', rows.map((r) => r.order_id)),
  ]);
  const storeName = new Map(stores.map((s) => [s.id, s.name]));
  const orderNumber = new Map(orders.map((o) => [o.id, o.order_number]));
  const orderStatus = new Map(orders.map((o) => [o.id, o.status]));
  // The customer paid one delivery fee per order, however many times the shop asked:
  // it sits on the order's delivered request, else its latest one in the range.
  const feeRow = new Map();
  for (const r of rows) {
    const held = feeRow.get(r.order_id);
    if (!held || (held.status !== 'delivered' && (r.status === 'delivered' || r.created_at > held.created_at))) feeRow.set(r.order_id, r);
  }
  const riderPay = new Map();
  for (const e of earnings) riderPay.set(e.request_id, (riderPay.get(e.request_id) ?? 0) + e.amount_paise);
  const stoppedBy = new Map();
  for (const h of history.sort((a, b) => new Date(a.created_at) - new Date(b.created_at))) stoppedBy.set(h.request_id, h.source);

  let list = rows.map((r) => {
    const zone = zoneFor(r, zones ?? []);
    return {
      ...r,
      zoneId: zone?.id ?? null,
      zoneName: zone?.name ?? null,
      storeName: storeName.get(r.store_id) ?? null,
      orderNumber: orderNumber.get(r.order_id) ?? null,
      riderPayPaise: riderPay.get(r.id) ?? 0,
      stoppedBy: stoppedBy.get(r.id) ?? null,
      feePaise: feeRow.get(r.order_id)?.id === r.id && !['cancelled', 'rejected'].includes(orderStatus.get(r.order_id)) ? r.customer_fee_paise ?? 0 : 0,
      partnerCostPaise: r.provider && r.provider !== 'own_fleet' && r.status === 'delivered' ? r.provider_cost_paise ?? 0 : 0,
      partnerAtRiskPaise: r.provider && r.provider !== 'own_fleet' && ['failed', 'cancelled'].includes(r.status) && r.booking_ref ? r.provider_cost_paise ?? 0 : 0,
      reason: maskDigits(reasonOf(r)),
    };
  });
  if (filters.zoneId === 'none') list = list.filter((r) => !r.zoneId);
  else if (filters.zoneId) list = list.filter((r) => r.zoneId === filters.zoneId);
  return { list, truncated, zones: zones ?? [] };
}

function tally(rows) {
  const count = (s) => rows.filter((r) => r.status === s).length;
  const delivered = count('delivered');
  const failed = count('failed');
  const cancelled = count('cancelled');
  const finished = delivered + failed + cancelled;
  const done = rows.filter((r) => r.status === 'delivered');
  return {
    total: rows.length,
    delivered,
    failed,
    cancelled,
    open: rows.length - finished,
    // Of those that ended, how many reached the customer (null until one ends).
    successRate: finished ? Math.round((delivered / finished) * 1000) / 10 : null,
    avgMinutesToDoor: average(done.map((r) => minutesBetween(r.created_at, r.delivered_at)).filter((v) => v !== null && v >= 0)),
    avgMinutesPickupToDoor: average(done.map((r) => minutesBetween(r.picked_up_at, r.delivered_at)).filter((v) => v !== null && v >= 0)),
    customerFeePaise: rows.reduce((s, r) => s + r.feePaise, 0),
    partnerCostPaise: rows.reduce((s, r) => s + r.partnerCostPaise, 0),
    partnerCostAtRiskPaise: rows.reduce((s, r) => s + r.partnerAtRiskPaise, 0),
    riderPayPaise: rows.reduce((s, r) => s + r.riderPayPaise, 0),
  };
}

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const r of rows) {
    const key = keyOf(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return groups;
}

const reasonOf = (r) => (r.status === 'failed' ? r.failure_reason : r.cancel_reason) || 'No reason given';
// Typed reasons can carry a phone number: long digit runs never leave the server.
const maskDigits = (text) => String(text).replace(/\+?\d[\d\s-]{8,}\d/g, (run) => (run.replace(/\D/g, '').length >= 10 ? '••••' : run));

/** Pay corrections made in the range (they belong to no delivery). Only when the report is not narrowed to a partner other than CPSE riders, or to a zone. */
async function riderAdjustments(filters) {
  if (filters.zoneId || (filters.provider && filters.provider !== 'own_fleet')) return null;
  const { start, end } = checkRange(filters.from, filters.to);
  const { data, error } = await supabaseAdmin.from('rider_earnings').select('amount_paise').eq('kind', 'adjustment').gte('created_at', start).lt('created_at', end);
  if (error) return null;
  return (data ?? []).reduce((s, e) => s + e.amount_paise, 0);
}

/** Roles without delivery.reports see counts and times, not money. */
function withoutMoney(figures) {
  const out = { ...figures };
  for (const key of MONEY) delete out[key];
  return out;
}

export async function report(filters, { money = true } = {}) {
  const [{ list, truncated, zones }, adjustments] = await Promise.all([enrich(filters), money ? riderAdjustments(filters) : null]);
  const zoneNames = new Map(zones.map((z) => [z.id, z.name]));
  const stopped = list.filter((r) => r.status === 'failed' || r.status === 'cancelled');

  const byProvider = [...groupBy(list, (r) => r.provider ?? 'undecided')]
    .map(([code, rows]) => ({ provider: code === 'undecided' ? null : code, label: code === 'undecided' ? 'Not chosen yet' : PROVIDER_LABELS[code] ?? code, ...tally(rows) }))
    .sort((a, b) => b.total - a.total);
  const byZone = [...groupBy(list, (r) => r.zoneId ?? 'none')]
    .map(([id, rows]) => ({ zoneId: id === 'none' ? null : id, name: id === 'none' ? 'Outside any zone' : zoneNames.get(id) ?? 'Zone', ...tally(rows) }))
    .sort((a, b) => b.total - a.total);
  const byDay = [...groupBy(list, (r) => istDate(r.created_at))]
    .map(([date, rows]) => ({ date, ...tally(rows) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const reasons = [...groupBy(stopped, (r) => `${r.status}|${r.reason}`)]
    .map(([key, rows]) => ({ status: key.split('|')[0], reason: rows[0].reason, count: rows.length }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);
  const stoppedBy = [...groupBy(stopped, (r) => r.stoppedBy ?? 'unknown')]
    .map(([source, rows]) => ({
      source, label: SOURCE_LABELS[source] ?? 'Unknown',
      failed: rows.filter((r) => r.status === 'failed').length, cancelled: rows.filter((r) => r.status === 'cancelled').length,
    }))
    .sort((a, b) => b.failed + b.cancelled - (a.failed + a.cancelled));
  const latestStopped = stopped
    .sort((a, b) => new Date(b.failed_at ?? b.cancelled_at ?? b.created_at) - new Date(a.failed_at ?? a.cancelled_at ?? a.created_at))
    .slice(0, 20)
    .map((r) => ({
      id: r.id, status: r.status, at: r.failed_at ?? r.cancelled_at ?? r.created_at, storeName: r.storeName, orderNumber: r.orderNumber,
      provider: r.provider, providerLabel: r.provider ? PROVIDER_LABELS[r.provider] ?? r.provider : null,
      reason: r.reason, stoppedBy: r.stoppedBy ? SOURCE_LABELS[r.stoppedBy] ?? r.stoppedBy : null,
    }));

  const strip = (f) => (money ? f : withoutMoney(f));
  const totals = tally(list);
  if (money) totals.riderAdjustmentsPaise = adjustments;
  return {
    report: {
      range: { from: filters.from, to: filters.to },
      filters: { provider: filters.provider ?? null, zoneId: filters.zoneId ?? null },
      truncated,
      includesMoney: money,
      totals: strip(totals),
      byProvider: byProvider.map(strip),
      byZone: byZone.map(strip),
      byDay: byDay.map(strip),
      failures: { reasons, stoppedBy, latest: latestStopped },
    },
  };
}

const CSV_COLUMNS = [
  'asked_at_india', 'order_number', 'shop', 'partner', 'zone', 'status', 'distance_km',
  'minutes_to_door', 'minutes_pickup_to_door', 'customer_fee_rupees', 'partner_cost_rupees', 'partner_cost_at_risk_rupees', 'rider_pay_rupees',
  'stopped_by', 'reason', 'delivery_id',
];

const istStamp = (at) => (at ? new Date(new Date(at).getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ') : '');

/** One row per delivery; no customer names, phones or addresses. */
export async function exportCsv(filters) {
  const { list, truncated } = await enrich(filters);
  const rows = list.map((r) => ({
    asked_at_india: istStamp(r.created_at),
    order_number: r.orderNumber ?? '',
    shop: r.storeName ?? '',
    partner: r.provider ? PROVIDER_LABELS[r.provider] ?? r.provider : '',
    zone: r.zoneName ?? 'Outside any zone',
    status: r.status,
    distance_km: r.distance_km ?? '',
    minutes_to_door: r.status === 'delivered' ? Math.round(minutesBetween(r.created_at, r.delivered_at) ?? 0) : '',
    minutes_pickup_to_door: r.status === 'delivered' && r.picked_up_at ? Math.round(minutesBetween(r.picked_up_at, r.delivered_at)) : '',
    // The same rules as the on-screen totals, so the columns add up to them.
    customer_fee_rupees: paiseToRupees(r.feePaise),
    partner_cost_rupees: r.partnerCostPaise ? paiseToRupees(r.partnerCostPaise) : '',
    partner_cost_at_risk_rupees: r.partnerAtRiskPaise ? paiseToRupees(r.partnerAtRiskPaise) : '',
    rider_pay_rupees: r.riderPayPaise ? paiseToRupees(r.riderPayPaise) : '',
    stopped_by: r.stoppedBy ? SOURCE_LABELS[r.stoppedBy] ?? r.stoppedBy : '',
    reason: FINISHED.includes(r.status) && r.status !== 'delivered' ? r.reason : '',
    delivery_id: r.id,
  }));
  return { csv: toCsv(CSV_COLUMNS, rows), count: rows.length, truncated };
}
