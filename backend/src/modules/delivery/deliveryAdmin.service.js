import { supabaseAdmin } from '../../lib/supabase.js';
import { conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { recordAdminAction } from '../admin/adminLog.js';
import * as delivery from './delivery.service.js';

/** Admin → Delivery (migration 0054): rules, partners, zones, every delivery, a summary. */

const fail = (error, message) => {
  if (error) throw internal(message);
};

const SETTING_COLUMNS = {
  isActive: 'is_active', selection: 'selection', offerTimeoutSeconds: 'offer_timeout_seconds', maxOfferAttempts: 'max_offer_attempts',
  searchRadiusKm: 'search_radius_km', avgSpeedKmph: 'avg_speed_kmph', riderBasePaise: 'rider_base_paise',
  riderPerKmPaise: 'rider_per_km_paise', riderCancelPaise: 'rider_cancel_paise', proofPhotoRequired: 'proof_photo_required',
  maxActiveDeliveries: 'max_active_deliveries',
};

export async function updateSettings(admin, changes) {
  const before = await delivery.settings();
  const patch = {};
  for (const [key, column] of Object.entries(SETTING_COLUMNS)) if (changes[key] !== undefined) patch[column] = changes[key];
  const { data, error } = await supabaseAdmin.from('delivery_settings').update(patch).eq('id', true).select('*').single();
  if (error?.code === '23514') throw unprocessable('INVALID_DELIVERY_SETTINGS', 'Those settings are outside the allowed limits.');
  if (error && ['42703', 'PGRST204'].includes(error.code)) throw conflict('That setting needs a database update (0058 or 0059). Ask the project owner to apply it.');
  fail(error, 'Could not save delivery settings.');
  const after = delivery.toSettings(data);
  const details = {};
  for (const key of Object.keys(SETTING_COLUMNS)) if (before[key] !== after[key]) details[key] = { from: before[key], to: after[key] };
  if (Object.keys(details).length) await recordAdminAction(admin, { action: 'delivery_settings_changed', targetType: 'settings', details });
  return { settings: after };
}

const toProvider = (row) => ({
  code: row.code, name: row.name, isEnabled: row.is_enabled, priority: row.priority,
  maxCostPaise: row.max_cost_paise ?? null, maxEtaMinutes: row.max_eta_minutes ?? null,
});

export async function listProviders() {
  await delivery.ensureProviders();
  const { data, error } = await supabaseAdmin.from('delivery_providers').select('*').order('priority');
  fail(error, 'Could not load delivery partners.');
  return { providers: (data ?? []).map(toProvider) };
}

export async function updateProvider(admin, code, changes) {
  await delivery.ensureProviders();
  const { data: row } = await supabaseAdmin.from('delivery_providers').select('*').eq('code', code).maybeSingle();
  if (!row) throw notFound('Delivery partner');
  const patch = {};
  if (changes.isEnabled !== undefined) patch.is_enabled = changes.isEnabled;
  if (changes.priority !== undefined) patch.priority = changes.priority;
  if (changes.maxCostPaise !== undefined) patch.max_cost_paise = changes.maxCostPaise;
  if (changes.maxEtaMinutes !== undefined) patch.max_eta_minutes = changes.maxEtaMinutes;
  const { data, error } = await supabaseAdmin.from('delivery_providers').update(patch).eq('code', code).select('*').single();
  fail(error, 'Could not save the partner.');
  const before = toProvider(row);
  const after = toProvider(data);
  const details = {};
  for (const key of Object.keys(after)) if (before[key] !== after[key]) details[key] = { from: before[key], to: after[key] };
  if (Object.keys(details).length) await recordAdminAction(admin, { action: 'delivery_provider_changed', targetType: 'delivery_provider', targetLabel: row.name, details });
  return { provider: after };
}

const toZone = (row) => ({
  id: row.id, name: row.name, city: row.city ?? null, centreLat: Number(row.centre_lat), centreLng: Number(row.centre_lng),
  radiusKm: Number(row.radius_km), isActive: row.is_active,
});

export async function listZones() {
  const { data, error } = await supabaseAdmin.from('delivery_zones').select('*').order('name');
  fail(error, 'Could not load zones.');
  return { zones: (data ?? []).map(toZone) };
}

export async function saveZone(admin, zoneId, input) {
  const row = { name: input.name, city: input.city ?? null, centre_lat: input.centreLat, centre_lng: input.centreLng, radius_km: input.radiusKm, is_active: input.isActive ?? true };
  const query = zoneId
    ? supabaseAdmin.from('delivery_zones').update(row).eq('id', zoneId).select('*').maybeSingle()
    : supabaseAdmin.from('delivery_zones').insert(row).select('*').single();
  const { data, error } = await query;
  fail(error, 'Could not save the zone.');
  if (!data) throw notFound('Zone');
  await recordAdminAction(admin, { action: 'delivery_zone_changed', targetType: 'delivery_zone', targetId: data.id, targetLabel: data.name, details: { created: !zoneId } });
  return { zone: toZone(data) };
}

export async function listRequests({ status, page = 1, limit = 20 }) {
  const from = (page - 1) * limit;
  let query = supabaseAdmin.from('delivery_requests').select('*', { count: 'exact' });
  if (status === 'open') query = query.in('status', delivery.OPEN);
  else if (status) query = query.eq('status', status);
  const { data, error, count } = await query.order('created_at', { ascending: false }).range(from, from + limit - 1);
  fail(error, 'Could not load deliveries.');
  const storeIds = [...new Set((data ?? []).map((r) => r.store_id))];
  const orderIds = (data ?? []).map((r) => r.order_id);
  const [{ data: stores }, { data: orders }] = await Promise.all([
    storeIds.length ? supabaseAdmin.from('stores').select('id, name').in('id', storeIds) : { data: [] },
    orderIds.length ? supabaseAdmin.from('orders').select('id, order_number').in('id', orderIds) : { data: [] },
  ]);
  const storeName = new Map((stores ?? []).map((s) => [s.id, s.name]));
  const orderNumber = new Map((orders ?? []).map((o) => [o.id, o.order_number]));
  const list = [];
  for (const row of data ?? []) {
    const view = await delivery.merchantView(row);
    list.push({ ...view, storeName: storeName.get(row.store_id) ?? null, orderNumber: orderNumber.get(row.order_id) ?? null, pickupOtp: undefined });
  }
  return { deliveries: list, total: count ?? 0 };
}

export async function requestDetail(requestId) {
  const { data: row } = await supabaseAdmin.from('delivery_requests').select('*').eq('id', requestId).maybeSingle();
  if (!row) throw notFound('Delivery');
  const [{ data: quotes }, { data: assignments }, view] = await Promise.all([
    supabaseAdmin.from('delivery_quotes').select('provider, serviceable, price_paise, eta_minutes, reason, chosen, created_at').eq('request_id', requestId).order('created_at'),
    supabaseAdmin.from('delivery_assignments').select('id, rider_id, status, distance_km, offered_at, responded_at, assigned_by').eq('request_id', requestId).order('offered_at'),
    delivery.merchantView(row),
  ]);
  const riderIds = [...new Set((assignments ?? []).map((a) => a.rider_id))];
  const { data: riders } = riderIds.length ? await supabaseAdmin.from('riders').select('id, full_name').in('id', riderIds) : { data: [] };
  const names = new Map((riders ?? []).map((r) => [r.id, r.full_name]));
  return {
    delivery: { ...view, pickupOtp: undefined },
    quotes: (quotes ?? []).map((q) => ({ provider: q.provider, providerLabel: delivery.PROVIDER_LABELS[q.provider], serviceable: q.serviceable, pricePaise: q.price_paise, etaMinutes: q.eta_minutes, reason: q.reason ?? null, chosen: q.chosen, at: q.created_at })),
    offers: (assignments ?? []).map((a) => ({ id: a.id, rider: { id: a.rider_id, name: names.get(a.rider_id) ?? null }, status: a.status, distanceKm: a.distance_km === null ? null : Number(a.distance_km), offeredAt: a.offered_at, respondedAt: a.responded_at ?? null, by: a.assigned_by })),
  };
}

export async function summary() {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const [{ data: recent, error }, { data: riders }] = await Promise.all([
    supabaseAdmin.from('delivery_requests').select('status, provider, failure_reason').gte('created_at', since),
    supabaseAdmin.from('riders').select('status, is_online'),
  ]);
  fail(error, 'Could not load the delivery summary.');
  const byStatus = {};
  const byProvider = {};
  for (const r of recent ?? []) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    if (r.provider) {
      byProvider[r.provider] ??= { total: 0, delivered: 0, failed: 0, cancelled: 0 };
      byProvider[r.provider].total += 1;
      if (['delivered', 'failed', 'cancelled'].includes(r.status)) byProvider[r.provider][r.status] += 1;
    }
  }
  return {
    summary: {
      lastSevenDays: { total: (recent ?? []).length, byStatus, byProvider },
      open: delivery.OPEN.reduce((n, s) => n + (byStatus[s] ?? 0), 0),
      riders: {
        applied: (riders ?? []).filter((r) => r.status === 'applied').length,
        approved: (riders ?? []).filter((r) => r.status === 'approved').length,
        online: (riders ?? []).filter((r) => r.is_online).length,
      },
    },
  };
}
