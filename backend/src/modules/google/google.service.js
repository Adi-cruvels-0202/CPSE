import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, internal, validationFailed } from '../../lib/errors.js';
import { env } from '../../config/env.js';
import { recordAdminAction } from '../admin/adminLog.js';

/**
 * Google Maps for shops, Phase 1 (migration 0057): a guided flow.
 *
 * The merchant creates or claims their Business Profile on Google themselves,
 * using details we prefill from their shop, and points its website at their
 * permanent CPSE link. We record how far they got. Nothing here calls Google or
 * acts on a listing: the status is the merchant's own report, and every change
 * is logged by trigger in google_connection_events.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

/**
 * Google Maps links merchants paste: the app's share links and Maps pages, on
 * an exact list of hosts (no lookalike domains).
 */
const SHARE_HOSTS = new Set(['maps.app.goo.gl', 'g.page']);
const MAPS_HOSTS = new Set(['maps.google.com', 'maps.google.co.in']);
const GOOGLE_HOSTS = new Set(['www.google.com', 'google.com', 'www.google.co.in', 'google.co.in']);

export function isGoogleMapsUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  if (SHARE_HOSTS.has(host)) return url.pathname.length > 1;
  if (MAPS_HOSTS.has(host)) return url.pathname.length > 1 || url.search.length > 1;
  if (host === 'goo.gl') return url.pathname.startsWith('/maps/');
  if (GOOGLE_HOSTS.has(host)) return url.pathname.startsWith('/maps');
  return false;
}

export const STATUSES = ['not_started', 'in_progress', 'pending_verification', 'verified', 'disconnected'];
export const PATHS = ['new_listing', 'existing_listing'];

/** The shop's permanent public link (spec §2.4). */
export const storefrontUrl = (store) => `${env.PUBLIC_APP_URL.replace(/\/$/, '')}/store/${store.slug}`;

// ── Settings ────────────────────────────────────────────────────────────────

export async function settings() {
  const { data, error } = await supabaseAdmin.from('google_business_settings').select('is_enabled').eq('id', true).maybeSingle();
  fail(error, 'Could not load the Google Maps settings.');
  return { isEnabled: Boolean(data?.is_enabled) };
}

export async function updateSettings(admin, { isEnabled }) {
  const before = await settings();
  const { data, error } = await supabaseAdmin
    .from('google_business_settings')
    // Upsert: the one settings row is made by migration 0057, but must not be
    // assumed (a restored or reset database may not have it).
    .upsert({ id: true, is_enabled: isEnabled })
    .select('is_enabled')
    .single();
  fail(error, 'Could not save the Google Maps settings.');
  const after = { isEnabled: data.is_enabled };
  if (before.isEnabled !== after.isEnabled) {
    await recordAdminAction(admin, {
      action: 'google_settings_changed',
      targetType: 'settings',
      targetLabel: 'Google Maps',
      details: { isEnabled: { from: before.isEnabled, to: after.isEnabled } },
    });
  }
  return { settings: after };
}

// ── Merchant ────────────────────────────────────────────────────────────────

async function connectionRow(storeId) {
  const { data, error } = await supabaseAdmin
    .from('google_business_connections')
    .select('*')
    .eq('store_id', storeId)
    .maybeSingle();
  fail(error, 'Could not load the Google Maps connection.');
  return data;
}

/** What Google asks for and the shop has not filled in yet. */
function profileGaps(store) {
  const gaps = [];
  if (!store.address_line1 || !store.city) gaps.push('address');
  if (store.latitude === null || store.latitude === undefined || store.longitude === null || store.longitude === undefined) gaps.push('location');
  if (!store.phone) gaps.push('phone');
  const hours = store.opening_hours ?? {};
  if (!Object.values(hours).some((windows) => Array.isArray(windows) && windows.length > 0)) gaps.push('hours');
  return gaps;
}

/** Details to copy into Google's form, straight from the shop. */
function prefill(store) {
  return {
    name: store.name,
    category: store.shop_category ?? null,
    phone: store.phone ?? null,
    website: storefrontUrl(store),
    address: {
      line1: store.address_line1 ?? null,
      line2: store.address_line2 ?? null,
      city: store.city ?? null,
      state: store.state ?? null,
      postalCode: store.postal_code ?? null,
      country: store.country ?? 'IN',
    },
    latitude: store.latitude === null || store.latitude === undefined ? null : Number(store.latitude),
    longitude: store.longitude === null || store.longitude === undefined ? null : Number(store.longitude),
    openingHours: store.opening_hours ?? null,
  };
}

function toConnection(row, store) {
  const current = storefrontUrl(store);
  return {
    status: row?.status ?? 'not_started',
    path: row?.path ?? null,
    mapsUrl: row?.maps_url ?? null,
    storefrontLinked: Boolean(row?.storefront_linked),
    // The merchant confirmed an older link: the shop's link changed since.
    storefrontLinkOutdated: Boolean(row?.storefront_linked && row.storefront_url && row.storefront_url !== current),
    statusChangedAt: row?.status_changed_at ?? null,
    updatedAt: row?.updated_at ?? null,
  };
}

/** `GET /merchant/stores/:storeId/google` */
export async function merchantView(store) {
  const [{ isEnabled }, row] = await Promise.all([settings(), connectionRow(store.id)]);
  return {
    google: {
      available: isEnabled,
      ...toConnection(row, store),
      storefrontUrl: storefrontUrl(store),
      isPublished: Boolean(store.is_published),
      profileGaps: profileGaps(store),
      prefill: prefill(store),
    },
  };
}

const googleOff = () =>
  new AppError(409, 'GOOGLE_MAPS_OFF', 'Connecting shops to Google Maps is not available yet.');

/**
 * `PUT /merchant/stores/:storeId/google`. Only the fields sent change. The
 * rules that keep the record honest:
 *   - a status past "not started" needs a path (new or existing listing);
 *   - "verified" needs the shop's Google Maps link;
 *   - "linked" records the shop link the merchant confirmed, so a later rename
 *     shows up as outdated;
 *   - going back to "not started" clears everything.
 */
export async function updateMerchant(store, merchant, input) {
  const { isEnabled } = await settings();
  if (!isEnabled) throw googleOff();

  const row = await connectionRow(store.id);
  const next = {
    path: input.path !== undefined ? input.path : row?.path ?? null,
    status: input.status ?? row?.status ?? 'not_started',
    maps_url: input.mapsUrl !== undefined ? input.mapsUrl : row?.maps_url ?? null,
    storefront_linked: input.storefrontLinked !== undefined ? input.storefrontLinked : Boolean(row?.storefront_linked),
    storefront_url: row?.storefront_url ?? null,
  };

  if (next.status === 'not_started') {
    Object.assign(next, { path: null, maps_url: null, storefront_linked: false, storefront_url: null });
  }
  if (input.storefrontLinked === true) next.storefront_url = storefrontUrl(store);
  if (!next.storefront_linked) next.storefront_url = null;

  const issues = [];
  if (next.status !== 'not_started' && next.status !== 'disconnected' && !next.path) {
    issues.push({ source: 'body', field: 'path', message: 'Say whether the shop is already on Google Maps.' });
  }
  if (next.status === 'verified' && !next.maps_url) {
    issues.push({ source: 'body', field: 'mapsUrl', message: 'Add the Google Maps link to your shop first.' });
  }
  if (issues.length) throw validationFailed({ issues });

  const statusChanged = (row?.status ?? 'not_started') !== next.status;
  const write = {
    store_id: store.id,
    ...next,
    ...(statusChanged || !row ? { status_changed_at: new Date().toISOString() } : {}),
    updated_by_type: 'merchant',
    updated_by_id: merchant.id,
  };

  const { error } = await supabaseAdmin.from('google_business_connections').upsert(write, { onConflict: 'store_id' });
  fail(error, 'Could not save the Google Maps connection.');

  return merchantView(store);
}

/** `GET /merchant/stores/:storeId/google/history` — newest first. */
export async function history(store, { page = 1, limit = 20 } = {}) {
  const from = (page - 1) * limit;
  const { data, error, count } = await supabaseAdmin
    .from('google_connection_events')
    .select('id, from_status, to_status, path, maps_url, storefront_linked, actor_type, created_at', { count: 'exact' })
    .eq('store_id', store.id)
    .order('created_at', { ascending: false })
    .range(from, from + limit - 1);
  fail(error, 'Could not load the Google Maps history.');
  return {
    events: (data ?? []).map((row) => ({
      id: row.id,
      at: row.created_at,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      path: row.path,
      mapsUrl: row.maps_url,
      storefrontLinked: row.storefront_linked,
      by: row.actor_type,
    })),
    total: count ?? 0,
  };
}

// ── Admin ───────────────────────────────────────────────────────────────────

/** Started or waiting for Google this long without a change: worth a nudge. */
export const STALLED_DAYS = 14;

/**
 * `GET /admin/google/connections` — every shop that started, with counts by
 * status. `status=stalled` lists those stuck in progress or verification.
 */
export async function adminList({ status, page = 1, limit = 20 }, now = new Date()) {
  const stalledBefore = new Date(now.getTime() - STALLED_DAYS * 86_400_000).toISOString();
  const from = (page - 1) * limit;

  let query = supabaseAdmin
    .from('google_business_connections')
    .select('*', { count: 'exact' })
    .neq('status', 'not_started')
    .order('status_changed_at', { ascending: true })
    .range(from, from + limit - 1);
  if (status === 'stalled') {
    query = query.in('status', ['in_progress', 'pending_verification']).lt('status_changed_at', stalledBefore);
  } else if (status) {
    query = query.eq('status', status);
  }
  const { data, error, count } = await query;
  fail(error, 'Could not load the Google Maps connections.');

  const storeIds = (data ?? []).map((row) => row.store_id);
  const stores = new Map();
  if (storeIds.length) {
    const { data: storeRows, error: storeError } = await supabaseAdmin
      .from('stores')
      .select('id, name, slug, city, is_published')
      .in('id', storeIds);
    fail(storeError, 'Could not load the stores.');
    for (const s of storeRows ?? []) stores.set(s.id, s);
  }

  const { data: all, error: countError } = await supabaseAdmin
    .from('google_business_connections')
    .select('status, status_changed_at')
    .neq('status', 'not_started');
  fail(countError, 'Could not count the Google Maps connections.');
  const counts = { in_progress: 0, pending_verification: 0, verified: 0, disconnected: 0, stalled: 0 };
  for (const row of all ?? []) {
    counts[row.status] = (counts[row.status] ?? 0) + 1;
    if (['in_progress', 'pending_verification'].includes(row.status) && row.status_changed_at < stalledBefore) counts.stalled += 1;
  }

  return {
    connections: (data ?? []).map((row) => {
      const store = stores.get(row.store_id);
      return {
        store: store
          ? { id: store.id, name: store.name, slug: store.slug, city: store.city ?? null, isPublished: store.is_published }
          : { id: row.store_id, name: null, slug: null, city: null, isPublished: false },
        ...toConnection(row, store ?? { slug: '' }),
        stalled: ['in_progress', 'pending_verification'].includes(row.status) && row.status_changed_at < stalledBefore,
      };
    }),
    counts,
    total: count ?? 0,
  };
}
