import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, forbidden, internal, notFound } from '../../lib/errors.js';
import { storeDocument } from '../../lib/documentUpload.js';
import { distanceKm, travelMinutes } from '../../lib/geo.js';
import { register, signInWithPassword, endSession, loadMerchant, toSession } from '../auth/auth.service.js';
import { recordAdminAction } from '../admin/adminLog.js';
import * as delivery from './delivery.service.js';
import * as incentives from './incentives.service.js';

/**
 * CPSE riders (migration 0054): their own sign-in at /rider (decision D3), a
 * profile and KYC documents an admin approves, going online with a location,
 * offers to accept or decline, and their deliveries and earnings. A rider
 * account is a CPSE account with a `riders` row; a shop account cannot be one.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

export const VEHICLES = ['bicycle', 'scooter', 'motorbike', 'car'];
export const DOC_TYPES = ['id_proof', 'driving_licence', 'vehicle_rc', 'photo'];
export const DOC_LABELS = { id_proof: 'ID proof (Aadhaar / PAN / voter ID)', driving_licence: 'Driving licence', vehicle_rc: 'Vehicle RC', photo: 'Your photo' };
const STATUS_LABELS = { applied: 'Waiting for approval', approved: 'Approved', rejected: 'Not approved', suspended: 'Suspended' };

export const toRider = (row, documents = []) => ({
  id: row.id,
  fullName: row.full_name,
  phone: row.phone,
  vehicleType: row.vehicle_type,
  vehicleNumber: row.vehicle_number ?? null,
  emergencyContactName: row.emergency_contact_name ?? null,
  emergencyContactPhone: row.emergency_contact_phone ?? null,
  zoneId: row.zone_id ?? null,
  status: row.status,
  statusLabel: STATUS_LABELS[row.status] ?? row.status,
  statusReason: row.status_reason ?? null,
  isOnline: row.is_online,
  lastSeenAt: row.last_seen_at ?? null,
  documents: documents.map((d) => ({ id: d.id, type: d.doc_type, label: DOC_LABELS[d.doc_type], uploadedAt: d.created_at })),
  missingDocuments: DOC_TYPES.filter((t) => t !== 'vehicle_rc' || row.vehicle_type !== 'bicycle').filter((t) => !documents.some((d) => d.doc_type === t)),
  createdAt: row.created_at,
});

export async function loadRider(id) {
  const { data, error } = await supabaseAdmin.from('riders').select('*').eq('id', id).maybeSingle();
  fail(error, 'Could not load the rider.');
  return data ?? null;
}

async function documentsOf(riderId) {
  const { data } = await supabaseAdmin.from('rider_documents').select('id, doc_type, created_at').eq('rider_id', riderId).order('created_at');
  return data ?? [];
}

export async function me(riderRow) {
  return { rider: toRider(riderRow, await documentsOf(riderRow.id)) };
}

/** `POST /rider/auth/register` — a new CPSE account that applies as a rider. */
export async function registerRider({ email, password, fullName, phone, vehicleType, vehicleNumber }) {
  const result = await register({ email, password, fullName, phone });
  const userId = result.customer?.id;
  if (!userId) throw internal('Could not create the account.');
  const { error } = await supabaseAdmin.from('riders').insert({
    id: userId, full_name: fullName, phone, vehicle_type: vehicleType, vehicle_number: vehicleNumber ?? null,
  });
  fail(error, 'Could not save the rider details.');
  const row = await loadRider(userId);
  return { rider: toRider(row), session: result.session, emailConfirmationRequired: result.emailConfirmationRequired };
}

/** `POST /rider/auth/apply` — an existing CPSE account (signed in) applies as a rider. */
export async function applyExisting(customer, { fullName, phone, vehicleType, vehicleNumber }) {
  if (await loadMerchant(customer.id)) throw forbidden('A shop account cannot be a rider account. Use a separate email.');
  if (await loadRider(customer.id)) throw conflict('You have already applied.');
  const { error } = await supabaseAdmin.from('riders').insert({
    id: customer.id, full_name: fullName ?? customer.full_name ?? 'Rider', phone, vehicle_type: vehicleType, vehicle_number: vehicleNumber ?? null,
  });
  fail(error, 'Could not save the rider details.');
  return me(await loadRider(customer.id));
}

/** `POST /rider/auth/login` — only accounts with a rider row get in. */
export async function login(credentials) {
  const data = await signInWithPassword(credentials);
  const [rider, merchant] = await Promise.all([loadRider(data.user.id), loadMerchant(data.user.id)]);
  if (!rider || merchant) {
    await endSession(data.session.access_token);
    throw new AppError(403, 'NOT_A_RIDER', 'This account is not a CPSE rider. Apply first.');
  }
  return { rider: toRider(rider, await documentsOf(rider.id)), session: toSession(data.session), roles: ['rider'] };
}

export async function updateProfile(riderRow, changes) {
  const patch = {};
  const map = { fullName: 'full_name', phone: 'phone', vehicleType: 'vehicle_type', vehicleNumber: 'vehicle_number', emergencyContactName: 'emergency_contact_name', emergencyContactPhone: 'emergency_contact_phone' };
  for (const [key, column] of Object.entries(map)) if (changes[key] !== undefined) patch[column] = changes[key];
  const { error } = await supabaseAdmin.from('riders').update(patch).eq('id', riderRow.id);
  fail(error, 'Could not save your details.');
  return me(await loadRider(riderRow.id));
}

export async function uploadDocument(riderRow, docType, file) {
  const stored = await storeDocument(file, `riders/${riderRow.id}`);
  const { error } = await supabaseAdmin.from('rider_documents').insert({
    rider_id: riderRow.id, doc_type: docType, storage_path: stored.storagePath, mime_type: stored.mimeType, size_bytes: stored.sizeBytes, sha256: stored.sha256,
  });
  fail(error, 'Could not save the document.');
  return me(riderRow);
}

/** Going online needs approval; a location keeps the rider in the offer radius. */
export async function setAvailability(riderRow, { online, lat, lng }) {
  if (online && riderRow.status !== 'approved') {
    throw forbidden(riderRow.status === 'suspended' ? 'Your rider account is suspended.' : 'You can go online once CPSE approves your account.');
  }
  const patch = { is_online: online, last_seen_at: new Date().toISOString() };
  if (lat !== undefined && lng !== undefined) {
    patch.last_lat = lat;
    patch.last_lng = lng;
  }
  const { data, error } = await supabaseAdmin.from('riders').update(patch).eq('id', riderRow.id).select('*').single();
  fail(error, 'Could not update your status.');
  return { rider: toRider(data, await documentsOf(riderRow.id)) };
}

/** Open offers for this rider, with what they would earn and how far. */
export async function offers(riderRow) {
  const { data, error } = await supabaseAdmin
    .from('delivery_assignments').select('id, request_id, distance_km, expires_at, offered_at')
    .eq('rider_id', riderRow.id).eq('status', 'offered').gt('expires_at', new Date().toISOString()).order('offered_at');
  fail(error, 'Could not load offers.');
  const s = await delivery.settings();
  const out = [];
  for (const a of data ?? []) {
    const row = await supabaseAdmin.from('delivery_requests').select('*').eq('id', a.request_id).maybeSingle();
    if (!row.data || row.data.status !== 'searching') continue;
    const view = await delivery.riderView(row.data);
    const bonusPaise = await incentives.peakBonusNow(row.data.pickup_lat, row.data.pickup_lng);
    out.push({
      id: a.id,
      expiresAt: a.expires_at,
      toPickupKm: a.distance_km === null ? null : Number(a.distance_km),
      tripKm: view.distanceKm,
      etaMinutes: travelMinutes((Number(a.distance_km) || 0) + (view.distanceKm ?? 0), s.avgSpeedKmph),
      payPaise: view.payPaise,
      // A peak bonus if it is finished while the window is open (the database decides at the door).
      bonusPaise,
      pickup: view.pickup,
      dropArea: view.drop.area ?? null,
      collectCashPaise: view.collectCashPaise,
    });
  }
  return { offers: out };
}

export async function deliveries(riderRow, { scope = 'active', page = 1, limit = 20 }) {
  const statuses = scope === 'active' ? ['assigned', 'picked_up', 'in_transit'] : ['delivered', 'cancelled', 'failed'];
  const from = (page - 1) * limit;
  const { data, error, count } = await supabaseAdmin
    .from('delivery_requests').select('*', { count: 'exact' })
    .eq('rider_id', riderRow.id).in('status', statuses)
    .order('created_at', { ascending: false }).range(from, from + limit - 1);
  fail(error, 'Could not load deliveries.');
  const list = [];
  for (const row of data ?? []) list.push(await delivery.riderView(row));
  return { deliveries: list, total: count ?? 0 };
}

export async function oneDelivery(riderRow, requestId) {
  const { data } = await supabaseAdmin.from('delivery_requests').select('*').eq('id', requestId).eq('rider_id', riderRow.id).maybeSingle();
  if (!data) throw notFound('Delivery');
  return { delivery: await delivery.riderView(data) };
}

/** Every pay line, in pages: the database API returns at most 1000 rows at once, and a total must not stop there. */
async function everyEarning(riderId) {
  const all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin.from('rider_earnings').select('kind, amount_paise, payout_id, created_at')
      .eq('rider_id', riderId).order('created_at').order('id').range(from, from + 999);
    fail(error, 'Could not load earnings.');
    all.push(...(data ?? []));
    if ((data ?? []).length < 1000) return all;
  }
}

export async function earnings(riderId, { page = 1, limit = 20 } = {}) {
  const from = (page - 1) * limit;
  const [{ data: rows, error, count }, all, { data: payouts }] = await Promise.all([
    supabaseAdmin.from('rider_earnings').select('*', { count: 'exact' })
      .eq('rider_id', riderId).order('created_at', { ascending: false }).range(from, from + limit - 1),
    everyEarning(riderId),
    supabaseAdmin.from('rider_payouts').select('id, amount_paise, earnings_count, reference, note, created_at').eq('rider_id', riderId).order('created_at', { ascending: false }),
  ]);
  fail(error, 'Could not load earnings.');
  // "Today" is the India-time day, as bonuses are.
  const startOfToday = new Date(incentives.indiaDayBounds(incentives.indiaTime().date).from);
  const summary = { unpaidPaise: 0, paidPaise: 0, todayPaise: 0, deliveries: 0 };
  for (const e of all) {
    if (e.payout_id) summary.paidPaise += e.amount_paise;
    else summary.unpaidPaise += e.amount_paise;
    if (new Date(e.created_at) >= startOfToday) summary.todayPaise += e.amount_paise;
  }
  summary.deliveries = all.filter((e) => e.kind === 'delivery').length;
  return {
    summary,
    earnings: (rows ?? []).map((e) => ({
      id: e.id, deliveryId: e.request_id, kind: e.kind, amountPaise: e.amount_paise,
      distanceKm: e.distance_km === null || e.distance_km === undefined ? null : Number(e.distance_km),
      // A bonus keeps the rule's name from when it was earned (migration 0059).
      note: e.note ?? null, paid: Boolean(e.payout_id), at: e.created_at,
    })),
    payouts: (payouts ?? []).map((p) => ({ id: p.id, amountPaise: p.amount_paise, earningsCount: p.earnings_count, reference: p.reference, note: p.note ?? null, at: p.created_at })),
    total: count ?? 0,
  };
}

// ── Admin ───────────────────────────────────────────────────────────────────

export async function listRiders({ status, search, page = 1, limit = 20 }) {
  const from = (page - 1) * limit;
  let query = supabaseAdmin.from('riders').select('*', { count: 'exact' });
  if (status) query = query.eq('status', status);
  if (search) query = query.or(`full_name.ilike.%${search.replace(/[%_,()]/g, '')}%,phone.ilike.%${search.replace(/[%_,()]/g, '')}%`);
  const { data, error, count } = await query.order('created_at', { ascending: false }).range(from, from + limit - 1);
  fail(error, 'Could not load riders.');
  const ids = (data ?? []).map((r) => r.id);
  const { data: busy } = ids.length
    ? await supabaseAdmin.from('delivery_requests').select('rider_id').in('rider_id', ids).in('status', ['assigned', 'picked_up', 'in_transit'])
    : { data: [] };
  const onJob = new Set((busy ?? []).map((b) => b.rider_id));
  return { riders: (data ?? []).map((r) => ({ ...toRider(r), onDelivery: onJob.has(r.id) })), total: count ?? 0 };
}

export async function riderDetail(riderId) {
  const row = await loadRider(riderId);
  if (!row) throw notFound('Rider');
  const docs = await supabaseAdmin.from('rider_documents').select('id, doc_type, mime_type, created_at').eq('rider_id', riderId).order('created_at');
  const { data: account } = await supabaseAdmin.from('customers').select('email').eq('id', riderId).maybeSingle();
  return {
    rider: { ...toRider(row, docs.data ?? []), email: account?.email ?? null },
    documents: (docs.data ?? []).map((d) => ({ id: d.id, type: d.doc_type, label: DOC_LABELS[d.doc_type], mimeType: d.mime_type, uploadedAt: d.created_at })),
    earnings: (await earnings(riderId, { limit: 10 })),
  };
}

export async function documentPath(riderId, documentId) {
  const { data } = await supabaseAdmin.from('rider_documents').select('storage_path').eq('id', documentId).eq('rider_id', riderId).maybeSingle();
  if (!data) throw notFound('Document');
  return data.storage_path;
}

const DECISIONS = {
  approve: { from: ['applied', 'rejected'], to: 'approved', action: 'rider_approved' },
  reject: { from: ['applied'], to: 'rejected', action: 'rider_rejected' },
  suspend: { from: ['approved'], to: 'suspended', action: 'rider_suspended' },
  reinstate: { from: ['suspended'], to: 'approved', action: 'rider_reinstated' },
};

export async function decide(admin, riderId, decision, { reason }) {
  const rule = DECISIONS[decision];
  const row = await loadRider(riderId);
  if (!row) throw notFound('Rider');
  if (!rule.from.includes(row.status)) throw conflict(`A rider who is ${STATUS_LABELS[row.status].toLowerCase()} cannot be ${rule.to}.`);
  if (decision === 'approve') {
    const docs = await documentsOf(riderId);
    const missing = toRider(row, docs).missingDocuments;
    if (missing.length) throw conflict(`Documents still missing: ${missing.map((t) => DOC_LABELS[t]).join(', ')}.`);
  }
  if (decision === 'suspend') {
    const { data: busy } = await supabaseAdmin.from('delivery_requests').select('id').eq('rider_id', riderId).in('status', ['assigned', 'picked_up', 'in_transit']);
    if (busy?.length) throw conflict('This rider is on a delivery. Reassign or finish it first.');
  }
  const { error } = await supabaseAdmin.from('riders').update({
    status: rule.to, status_reason: reason ?? null, reviewed_by: admin.id, reviewed_at: new Date().toISOString(),
    ...(rule.to !== 'approved' ? { is_online: false } : {}),
  }).eq('id', riderId).eq('status', row.status);
  fail(error, 'Could not update the rider.');
  if (rule.to === 'suspended') {
    await supabaseAdmin.from('delivery_assignments').update({ status: 'cancelled', responded_at: new Date().toISOString() }).eq('rider_id', riderId).eq('status', 'offered');
  }
  await recordAdminAction(admin, { action: rule.action, targetType: 'rider', targetId: riderId, targetLabel: row.full_name, reason: reason ?? null });
  return riderDetail(riderId);
}

/**
 * Records a payout made outside the app (decision D6: no bank details held).
 * Covers every unpaid earning at this moment; the amount is computed here, so
 * it always matches the lines it settles.
 */
export async function recordPayout(admin, riderId, { reference, note }) {
  const row = await loadRider(riderId);
  if (!row) throw notFound('Rider');
  // Migration 0059: one locked step settles every unpaid line, and a reference is used once.
  const { data: result, error: rpcError } = await supabaseAdmin.rpc('record_rider_payout', {
    p_rider_id: riderId, p_reference: reference, p_note: note ?? null, p_recorded_by: admin.id,
  });
  let amount;
  let count;
  if (!rpcError) {
    if (result === 'not_found') throw notFound('Rider');
    if (result === 'nothing_owed') throw conflict('Nothing is owed to this rider right now.');
    if (result === 'duplicate_reference') throw conflict('A payout with this reference is already recorded for this rider.');
    const { data: payout, error: loadError } = await supabaseAdmin.from('rider_payouts').select('amount_paise, earnings_count').eq('id', result).single();
    fail(loadError, 'Could not load the payout.');
    amount = payout.amount_paise;
    count = payout.earnings_count;
  } else if (rpcError.code === '23505') {
    throw conflict('A payout with this reference is already recorded for this rider.');
  } else if (['42883', 'PGRST202'].includes(rpcError.code)) {
    ({ amount, count } = await recordPayoutBefore0059(admin, riderId, { reference, note }));
  } else {
    throw internal('Could not record the payout.');
  }
  await recordAdminAction(admin, {
    action: 'rider_payout_recorded', targetType: 'rider', targetId: riderId, targetLabel: row.full_name,
    details: { amountPaise: amount, earnings: count, reference },
  });
  return riderDetail(riderId);
}

/**
 * A correction to a rider's pay (migration 0059): a new signed line with a
 * reason, never an edit. The key makes a retried request harmless.
 */
export async function adjustEarnings(admin, riderId, { amountPaise, note, key }) {
  const row = await loadRider(riderId);
  if (!row) throw notFound('Rider');
  const { data: result, error } = await supabaseAdmin.rpc('post_rider_adjustment', {
    p_rider_id: riderId, p_amount_paise: amountPaise, p_note: note, p_key: key, p_created_by: admin.id,
  });
  if (error && ['42883', 'PGRST202'].includes(error.code)) throw conflict('Pay corrections need database update 0059. Ask the project owner to apply it.');
  if (error) throw internal('Could not record the correction.');
  if (result === 'not_found') throw notFound('Rider');
  if (result !== 'duplicate') {
    await recordAdminAction(admin, {
      action: 'rider_earning_adjusted', targetType: 'rider', targetId: riderId, targetLabel: row.full_name,
      details: { amountPaise, note, key },
    });
  }
  return riderDetail(riderId);
}

/** The old way, until migration 0059 is applied. */
async function recordPayoutBefore0059(admin, riderId, { reference, note }) {
  const { data: unpaid, error } = await supabaseAdmin.from('rider_earnings').select('id, amount_paise').eq('rider_id', riderId).is('payout_id', null);
  fail(error, 'Could not load earnings.');
  const amount = (unpaid ?? []).reduce((sum, e) => sum + e.amount_paise, 0);
  if (!unpaid?.length || amount <= 0) throw conflict('Nothing is owed to this rider right now.');
  const { data: payout, error: insertError } = await supabaseAdmin
    .from('rider_payouts').insert({ rider_id: riderId, amount_paise: amount, earnings_count: unpaid.length, reference, note: note ?? null, recorded_by: admin.id })
    .select('*').single();
  fail(insertError, 'Could not record the payout.');
  const { data: linked, error: linkError } = await supabaseAdmin
    .from('rider_earnings').update({ payout_id: payout.id }).in('id', unpaid.map((e) => e.id)).is('payout_id', null).select('id');
  if (linkError || (linked?.length ?? 0) !== unpaid.length) {
    // Another payout settled some of these lines first: undo this one rather than record money twice.
    if (linked?.length) await supabaseAdmin.from('rider_earnings').update({ payout_id: null }).eq('payout_id', payout.id);
    await supabaseAdmin.from('rider_payouts').delete().eq('id', payout.id);
    throw conflict('Another payout was recorded at the same time. Refresh and check what is still owed.');
  }
  return { amount, count: unpaid.length };
}

/** Admin assigns a delivery to a rider directly (they agreed by phone). */
export async function adminAssign(admin, requestId, riderId) {
  const rider = await loadRider(riderId);
  if (!rider || rider.status !== 'approved') throw conflict('Only an approved rider can be assigned.');
  const { data: busy } = await supabaseAdmin.from('delivery_requests').select('id').eq('rider_id', riderId).in('status', ['assigned', 'picked_up', 'in_transit']);
  const { maxActiveDeliveries } = await delivery.settings();
  if ((busy?.length ?? 0) >= maxActiveDeliveries) {
    throw conflict(maxActiveDeliveries === 1 ? 'This rider is already on a delivery.' : `This rider already has ${maxActiveDeliveries} deliveries, the most allowed.`);
  }
  const { data: row } = await supabaseAdmin.from('delivery_requests').select('*').eq('id', requestId).maybeSingle();
  if (!row) throw notFound('Delivery');
  if (!['requested', 'searching'].includes(row.status) || (row.provider && row.provider !== 'own_fleet' && row.booking_ref)) {
    throw conflict('This delivery already has a rider or partner. Cancel it first to reassign.');
  }
  await supabaseAdmin.from('delivery_assignments').update({ status: 'cancelled', responded_at: new Date().toISOString() }).eq('request_id', requestId).eq('status', 'offered');
  const { data: assignment, error } = await supabaseAdmin.from('delivery_assignments').insert({
    request_id: requestId, rider_id: riderId, status: 'accepted', assigned_by: 'admin', responded_at: new Date().toISOString(),
    distance_km: distanceKm(rider.last_lat, rider.last_lng, row.pickup_lat, row.pickup_lng), expires_at: new Date().toISOString(),
  }).select('id').single();
  if (error?.code === '23505') throw conflict('Someone else just assigned this delivery.');
  fail(error, 'Could not assign.');
  const { data: moved, error: moveError } = await supabaseAdmin
    .from('delivery_requests').update({ status: 'assigned', rider_id: riderId, provider: 'own_fleet', assigned_at: new Date().toISOString() })
    .eq('id', requestId).eq('status', row.status).select('*').maybeSingle();
  if (moveError || !moved) {
    await supabaseAdmin.from('delivery_assignments').update({ status: 'cancelled', responded_at: new Date().toISOString() }).eq('id', assignment.id);
    // Migration 0059's trigger: the rider took another delivery a moment ago and is at the limit.
    if (moveError?.code === '23514') throw conflict('This rider just reached the most deliveries allowed at once.');
    fail(moveError, 'Could not assign.');
    throw conflict('The delivery changed. Refresh and try again.');
  }
  await supabaseAdmin.from('delivery_status_history').insert({ request_id: requestId, from_status: row.status, to_status: 'assigned', source: 'admin', note: `Assigned to ${rider.full_name}` });
  await recordAdminAction(admin, { action: 'delivery_assigned', targetType: 'delivery', targetId: requestId, targetLabel: rider.full_name, details: { riderId } });
  return moved;
}
