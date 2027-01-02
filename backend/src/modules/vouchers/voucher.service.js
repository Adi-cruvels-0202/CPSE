import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { recordResult } from '../../lib/serviceHealth.js';
import { recordAdminAction } from '../admin/adminLog.js';
import { getSettings, myRewards } from '../rewards/rewards.service.js';
import { voucherProvider, defaultProviderName, ProviderUnavailable } from './providers/index.js';

/**
 * Brand gift vouchers bought with CPSE coins (migration 0053).
 *
 * The coins come off in the same transaction that creates the voucher order,
 * then the provider is asked to issue. A definite "no" returns the coins; an
 * unknown outcome (timeout) leaves the order 'issuing' and the reconciliation
 * job asks the provider later. So a customer is never charged without a
 * voucher, and never refunded for a voucher they did get.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

/** After this long without the provider ever seeing the order, it is safe to give the coins back. */
const NOT_FOUND_GRACE_MS = 15 * 60_000;
/** Reconciliation leaves a just-tried order alone for this long. */
const RETRY_AFTER_MS = 2 * 60_000;

const ORDER_COLUMNS =
  'id, customer_id, brand_id, provider, brand_name, denomination_paise, coins, coin_value_paise, status, provider_order_ref, code, pin, valid_until, failure_reason, attempts, last_attempt_at, issued_at, failed_at, created_at';

export const toBrand = (row) => ({
  id: row.id,
  provider: row.provider,
  providerBrandId: row.provider_brand_id,
  name: row.name,
  category: row.category ?? null,
  description: row.description ?? null,
  terms: row.terms ?? null,
  logoUrl: row.logo_url ?? null,
  denominationsPaise: row.denominations_paise ?? [],
  isActive: row.is_active,
  sortOrder: row.sort_order ?? 0,
});

/** The customer's view: the code only once issued, and only to them. */
const toMyVoucher = (row) => ({
  id: row.id,
  brand: { id: row.brand_id, name: row.brand_name },
  valuePaise: row.denomination_paise,
  coins: row.coins,
  status: row.status,
  code: row.status === 'issued' ? row.code : null,
  pin: row.status === 'issued' ? row.pin ?? null : null,
  validUntil: row.status === 'issued' ? row.valid_until ?? null : null,
  failureReason: row.status === 'failed' ? 'The voucher could not be issued. Your coins were returned.' : null,
  createdAt: row.created_at,
  issuedAt: row.issued_at ?? null,
});

/** The admin's view: everything except the code and PIN themselves. */
const toAdminOrder = (row, customer) => ({
  id: row.id,
  customer: customer ?? { id: row.customer_id },
  brand: { id: row.brand_id, name: row.brand_name },
  provider: row.provider,
  valuePaise: row.denomination_paise,
  coins: row.coins,
  status: row.status,
  providerOrderRef: row.provider_order_ref ?? null,
  hasCode: Boolean(row.code),
  failureReason: row.failure_reason ?? null,
  attempts: row.attempts,
  lastAttemptAt: row.last_attempt_at ?? null,
  createdAt: row.created_at,
  issuedAt: row.issued_at ?? null,
  failedAt: row.failed_at ?? null,
});

const coinsFor = (valuePaise, coinValuePaise) => Math.ceil(valuePaise / coinValuePaise);

// ── Customer ────────────────────────────────────────────────────────────────

/** `GET /vouchers` — what can be bought, priced in coins, and the customer's balance. */
export async function catalogue(customerId) {
  const settings = await getSettings();
  const { data, error } = await supabaseAdmin
    .from('voucher_brands')
    .select('*')
    .eq('is_active', true)
    .order('sort_order')
    .order('name');
  fail(error, 'Could not load the vouchers.');
  const { wallet } = await myRewards(customerId);
  return {
    vouchersEnabled: settings.vouchersEnabled,
    coinValuePaise: settings.coinValuePaise,
    availableCoins: wallet.available,
    redemptionSuspended: wallet.redemptionSuspended,
    brands: settings.vouchersEnabled
      ? (data ?? []).map((row) => {
          const brand = toBrand(row);
          return {
            id: brand.id, name: brand.name, category: brand.category, description: brand.description, terms: brand.terms, logoUrl: brand.logoUrl,
            options: brand.denominationsPaise.map((valuePaise) => ({ valuePaise, coins: coinsFor(valuePaise, settings.coinValuePaise) })),
          };
        })
      : [],
  };
}

function translateCreateError(error) {
  const message = error?.message ?? '';
  if (message.includes('VOUCHERS_OFF')) return new AppError(409, 'VOUCHERS_OFF', 'Vouchers are not available right now.');
  if (message.includes('VOUCHER_UNAVAILABLE')) return new AppError(409, 'VOUCHER_UNAVAILABLE', 'That voucher is no longer available. Please pick another.');
  if (message.includes('VOUCHER_DAILY_LIMIT')) {
    const limit = message.split('VOUCHER_DAILY_LIMIT:')[1]?.match(/\d+/)?.[0];
    return new AppError(409, 'VOUCHER_DAILY_LIMIT', `You can get ${limit ?? 'only a few'} vouchers a day. Please try again tomorrow.`);
  }
  if (message.includes('INSUFFICIENT_COINS')) return unprocessable('INSUFFICIENT_COINS', 'You do not have enough CPSE coins for this voucher.');
  if (message.includes('REDEMPTION_SUSPENDED')) return unprocessable('COINS_UNAVAILABLE', 'Using coins is paused on your account. Contact CPSE support.');
  return null;
}

async function orderRow(id) {
  const { data, error } = await supabaseAdmin.from('voucher_orders').select(ORDER_COLUMNS).eq('id', id).maybeSingle();
  fail(error, 'Could not load the voucher.');
  if (!data) throw notFound('Voucher');
  return data;
}

/**
 * `POST /me/vouchers` — buy a voucher with coins. Replaying the same
 * idempotency key returns the same voucher order and never takes coins twice.
 */
export async function buy(customer, { brandId, valuePaise, idempotencyKey }) {
  // Refuse before taking any coins if this brand's provider cannot be reached at all.
  const { data: brand } = await supabaseAdmin.from('voucher_brands').select('provider').eq('id', brandId).maybeSingle();
  if (brand) {
    try {
      voucherProvider(brand.provider);
    } catch (error) {
      // On sale but not usable: no call was made, so count it here.
      await recordResult({ kind: 'voucher_provider', subject: brand.provider, operation: 'issue', ok: false, error: error.message });
      throw error;
    }
  }
  const { data, error } = await supabaseAdmin.rpc('create_voucher_order', {
    p_customer_id: customer.id,
    p_brand_id: brandId,
    p_denomination_paise: valuePaise,
    p_idempotency_key: idempotencyKey,
  });
  if (error) {
    // Two taps racing with the same key: the second hits the unique index.
    if (error.code === '23505') {
      const { data: existing } = await supabaseAdmin
        .from('voucher_orders').select('id').eq('customer_id', customer.id).eq('idempotency_key', idempotencyKey).maybeSingle();
      if (existing) return { voucher: toMyVoucher(await orderRow(existing.id)), replayed: true };
    }
    const known = translateCreateError(error);
    if (known) throw known;
    logger.error('could not create a voucher order', { reason: error.message });
    throw internal('Could not get the voucher.');
  }
  const id = data.voucher_order_id;
  if (!data.replayed) await attemptIssue(id, customer);
  const row = await orderRow(id);
  if (row.customer_id !== customer.id) throw notFound('Voucher');
  return { voucher: toMyVoucher(row), replayed: Boolean(data.replayed) };
}

/**
 * Ask the provider once and record the answer. Never throws for a provider
 * problem: an unknown outcome simply leaves the order for reconciliation.
 */
async function attemptIssue(id, customer = null) {
  const row = await orderRow(id);
  if (row.status !== 'issuing') return row.status;
  const { data: brand } = await supabaseAdmin.from('voucher_brands').select('provider_brand_id').eq('id', row.brand_id).maybeSingle();
  await supabaseAdmin
    .from('voucher_orders')
    .update({ attempts: row.attempts + 1, last_attempt_at: new Date().toISOString() })
    .eq('id', id);

  let result;
  try {
    const provider = voucherProvider(row.provider);
    let who = customer;
    // The signed-in customer may not carry a phone; read the profile then.
    if (!who || who.phone === undefined) {
      const { data: c } = await supabaseAdmin.from('customers').select('full_name, email, phone').eq('id', row.customer_id).maybeSingle();
      who = { name: c?.full_name ?? null, email: c?.email ?? null, phone: c?.phone ?? null };
    }
    result = await provider.issue({
      reference: row.id,
      providerBrandId: brand?.provider_brand_id,
      amountPaise: row.denomination_paise,
      // Hubble needs a name, phone and email for a customer order; nothing more is sent.
      customer: { name: who.full_name ?? who.name ?? null, email: who.email ?? null, phone: who.phone ?? null },
    });
  } catch (error) {
    // Unknown outcome (or the provider is switched off): keep the coins held.
    logger.warn('voucher issue outcome unknown; reconciliation will check', { voucherOrderId: id, reason: error?.message });
    return 'issuing';
  }
  return record(id, result);
}

async function record(id, result) {
  if (result.status === 'issued') {
    const { data, error } = await supabaseAdmin.rpc('complete_voucher_order', {
      p_id: id,
      p_provider_order_ref: result.providerOrderRef ?? null,
      p_code: result.code,
      p_pin: result.pin ?? null,
      p_valid_until: result.validUntil ?? null,
    });
    if (error) {
      logger.error('could not record an issued voucher', { voucherOrderId: id, reason: error.message });
      return 'issuing';
    }
    if (data === 'conflict') logger.error('provider issued a voucher for an order already failed — check with the provider', { voucherOrderId: id });
    return 'issued';
  }
  if (result.status === 'failed') {
    const { error } = await supabaseAdmin.rpc('fail_voucher_order', { p_id: id, p_reason: result.reason ?? 'The provider could not issue it.' });
    if (error) {
      logger.error('could not return coins for a failed voucher', { voucherOrderId: id, reason: error.message });
      return 'issuing';
    }
    return 'failed';
  }
  return 'issuing';
}

/** `GET /me/vouchers` — newest first, with codes for issued ones. */
export async function myVouchers(customerId, { page = 1, limit = 20 } = {}) {
  const from = (page - 1) * limit;
  const { data, error, count } = await supabaseAdmin
    .from('voucher_orders')
    .select(ORDER_COLUMNS, { count: 'exact' })
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
    .range(from, from + limit - 1);
  fail(error, 'Could not load your vouchers.');
  return { vouchers: (data ?? []).map(toMyVoucher), total: count ?? 0 };
}

/** `GET /me/vouchers/:id` — one voucher, refreshed from the provider if still issuing. */
export async function myVoucher(customerId, id) {
  let row = await orderRow(id);
  if (row.customer_id !== customerId) throw notFound('Voucher');
  if (row.status === 'issuing') {
    await reconcileOne(row, { now: new Date(), force: true });
    row = await orderRow(id);
  }
  return { voucher: toMyVoucher(row) };
}

// ── Reconciliation ──────────────────────────────────────────────────────────

async function reconcileOne(row, { now, force = false }) {
  if (row.status !== 'issuing') return row.status;
  if (!force && row.last_attempt_at && now - new Date(row.last_attempt_at) < RETRY_AFTER_MS) return 'issuing';
  let answer;
  let provider;
  try {
    provider = voucherProvider(row.provider);
  } catch (error) {
    // Coins are held and nobody can be asked: that is a failure, not a quiet wait.
    await recordResult({ kind: 'voucher_provider', subject: row.provider, operation: 'status', ok: false, error: error.message });
    return 'issuing';
  }
  try {
    answer = await provider.status({ reference: row.id, amountPaise: row.denomination_paise });
  } catch (error) {
    if (!(error instanceof ProviderUnavailable)) logger.warn('voucher status check failed', { voucherOrderId: row.id, reason: error?.message });
    return 'issuing';
  }
  if (answer.status === 'issued' || answer.status === 'failed') return record(row.id, answer);
  if (answer.status === 'not_found') {
    // The provider never saw it. Within the grace period, ask again (the
    // reference makes that safe); after it, the coins go back.
    if (now - new Date(row.created_at) > NOT_FOUND_GRACE_MS) {
      return record(row.id, { status: 'failed', reason: 'The provider never received the order.' });
    }
    return attemptIssue(row.id);
  }
  return 'issuing';
}

/** Job `voucher-reconciliation`: settle every order whose outcome is unknown. */
export async function reconcile({ now = new Date() } = {}) {
  const { data, error } = await supabaseAdmin
    .from('voucher_orders')
    .select(ORDER_COLUMNS)
    .eq('status', 'issuing')
    .order('created_at')
    .limit(100);
  if (error) throw new Error(error.message);
  const summary = { checked: 0, issued: 0, failed: 0, stillIssuing: 0 };
  for (const row of data ?? []) {
    summary.checked += 1;
    const outcome = await reconcileOne(row, { now });
    if (outcome === 'issued') summary.issued += 1;
    else if (outcome === 'failed') summary.failed += 1;
    else summary.stillIssuing += 1;
  }
  return summary;
}

// ── Admin ───────────────────────────────────────────────────────────────────

export async function listBrands() {
  const { data, error } = await supabaseAdmin.from('voucher_brands').select('*').order('sort_order').order('name');
  fail(error, 'Could not load the brands.');
  return { brands: (data ?? []).map(toBrand), provider: defaultProviderName() };
}

/** Pull the provider's catalogue. New brands arrive switched off; existing ones keep their on/off and order. */
export async function syncCatalogue(admin) {
  const providerName = defaultProviderName();
  const brands = await voucherProvider(providerName).catalogue();
  // One read and a few bulk writes, not two round trips per brand: a
  // catalogue has hundreds of brands. The upsert never sends is_active or
  // sort_order, so new brands get the column defaults (off, 0) and existing
  // ones keep theirs.
  const { data: existingRows, error: readError } = await supabaseAdmin
    .from('voucher_brands').select('provider_brand_id').eq('provider', providerName);
  fail(readError, 'Could not load the brands.');
  const known = new Set((existingRows ?? []).map((r) => r.provider_brand_id));
  const rows = [...new Map(brands.map((b) => [b.providerBrandId, {
    provider: providerName, provider_brand_id: b.providerBrandId,
    name: b.name, category: b.category ?? null, description: b.description ?? null, terms: b.terms ?? null,
    logo_url: b.logoUrl ?? null, denominations_paise: b.denominationsPaise,
  }])).values()];
  for (let k = 0; k < rows.length; k += 200) {
    const { error } = await supabaseAdmin
      .from('voucher_brands').upsert(rows.slice(k, k + 200), { onConflict: 'provider,provider_brand_id' });
    fail(error, 'Could not save the brands.');
  }
  const added = rows.filter((r) => !known.has(r.provider_brand_id)).length;
  const updated = rows.length - added;
  await recordAdminAction(admin, { action: 'voucher_catalogue_synced', targetType: 'settings', details: { provider: providerName, added, updated } });
  return { ...(await listBrands()), sync: { added, updated } };
}

/** Switch a brand on or off, reorder it, or narrow its face values. */
export async function updateBrand(admin, id, { isActive, sortOrder, denominationsPaise }) {
  const { data: row, error } = await supabaseAdmin.from('voucher_brands').select('*').eq('id', id).maybeSingle();
  fail(error, 'Could not load the brand.');
  if (!row) throw notFound('Brand');
  const changes = {};
  if (isActive !== undefined) changes.is_active = isActive;
  if (sortOrder !== undefined) changes.sort_order = sortOrder;
  if (denominationsPaise !== undefined) changes.denominations_paise = [...new Set(denominationsPaise)].sort((a, b) => a - b);
  const { data, error: updateError } = await supabaseAdmin.from('voucher_brands').update(changes).eq('id', id).select('*').single();
  if (updateError) {
    if (updateError.code === '23514') throw unprocessable('INVALID_VOUCHER_BRAND', 'Give between 1 and 20 face values, each above zero.');
    throw internal('Could not save the brand.');
  }
  const before = toBrand(row);
  const details = {};
  for (const key of ['isActive', 'sortOrder', 'denominationsPaise']) {
    const after = toBrand(data)[key];
    if (JSON.stringify(before[key]) !== JSON.stringify(after)) details[key] = { from: before[key], to: after };
  }
  if (Object.keys(details).length) {
    await recordAdminAction(admin, { action: 'voucher_brand_changed', targetType: 'voucher_brand', targetId: id, targetLabel: row.name, details });
  }
  return { brand: toBrand(data) };
}

export async function listOrders({ status, page = 1, limit = 20 } = {}) {
  const from = (page - 1) * limit;
  let query = supabaseAdmin.from('voucher_orders').select(ORDER_COLUMNS, { count: 'exact' });
  if (status) query = query.eq('status', status);
  const { data, error, count } = await query.order('created_at', { ascending: false }).range(from, from + limit - 1);
  fail(error, 'Could not load voucher orders.');
  const ids = [...new Set((data ?? []).map((r) => r.customer_id))];
  const { data: people } = ids.length ? await supabaseAdmin.from('customers').select('id, email, full_name').in('id', ids) : { data: [] };
  const byId = new Map((people ?? []).map((p) => [p.id, { id: p.id, email: p.email, name: p.full_name ?? null }]));
  return { orders: (data ?? []).map((r) => toAdminOrder(r, byId.get(r.customer_id))), total: count ?? 0 };
}

export async function voucherSummary() {
  const { data, error } = await supabaseAdmin.from('voucher_orders').select('status, coins, denomination_paise');
  fail(error, 'Could not load the voucher summary.');
  const summary = { issued: 0, issuing: 0, failed: 0, coinsSpent: 0, valueIssuedPaise: 0 };
  for (const r of data ?? []) {
    summary[r.status] += 1;
    if (r.status === 'issued') {
      summary.coinsSpent += r.coins;
      summary.valueIssuedPaise += r.denomination_paise;
    }
  }
  return { summary };
}

/** "Check with the provider now" for one order whose outcome is unknown. Logged. */
export async function checkOrder(admin, id) {
  const row = await orderRow(id);
  if (row.status !== 'issuing') throw conflict(`This voucher is already ${row.status}.`);
  const outcome = await reconcileOne(row, { now: new Date(), force: true });
  await recordAdminAction(admin, {
    action: 'voucher_order_resolved', targetType: 'voucher_order', targetId: id, targetLabel: `${row.brand_name} ₹${row.denomination_paise / 100}`,
    details: { outcome },
  });
  const [{ data: person }, fresh] = await Promise.all([
    supabaseAdmin.from('customers').select('id, email, full_name').eq('id', row.customer_id).maybeSingle(),
    orderRow(id),
  ]);
  return { order: toAdminOrder(fresh, person ? { id: person.id, email: person.email, name: person.full_name ?? null } : undefined), outcome };
}
