import { supabaseAdmin } from '../../lib/supabase.js';
import { conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { recordAdminAction } from '../admin/adminLog.js';

/**
 * Coupon campaigns (migration 0061, spec §3.8 part 2): coupons grouped under
 * one rupee budget. CPSE campaigns group CPSE coupons (CPSE pays); a shop's
 * campaign groups its own coupons (the discount comes off its own orders).
 *
 * The database enforces the budget as each coupon use is recorded (under a
 * lock on the campaign), and stamps the use with its campaign; this module
 * creates and changes campaigns, and tells checkout when a campaign is over
 * or used up so the customer sees why before placing the order.
 */

const MISSING = new Set(['42P01', 'PGRST205', '42883', 'PGRST202', '42703', 'PGRST204']);
const notReady = () => conflict('Coupon campaigns need database migration 0061. Ask the project owner to run it.');
const fail = (error, message) => {
  if (!error) return;
  if (MISSING.has(error.code)) throw notReady();
  throw internal(message);
};

const COLUMNS = 'id, name, store_id, budget_paise, spent_paise, starts_at, ends_at, is_active, created_by_type, created_at, updated_at';

function stateOf(row, now = new Date()) {
  if (new Date(row.ends_at) <= now) return 'ended';
  if (!row.is_active) return 'paused';
  if (new Date(row.starts_at) > now) return 'upcoming';
  return 'running';
}

async function present(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [{ data: stats, error }, { data: coupons, error: couponError }] = await Promise.all([
    supabaseAdmin.rpc('coupon_campaign_stats', { p_campaign_ids: ids }),
    supabaseAdmin.from('coupons').select('id, code, title, coupon_campaign_id, is_active').in('coupon_campaign_id', ids),
  ]);
  fail(error ?? couponError, 'Could not load campaign spending.');
  const by = new Map((stats ?? []).map((s) => [s.campaign_id, s]));
  return rows.map((row) => {
    const s = by.get(row.id);
    // The campaign's own figure, kept by the database under its lock.
    const spent = row.spent_paise ?? 0;
    return {
      id: row.id,
      name: row.name,
      storeId: row.store_id ?? null,
      fundedBy: row.store_id ? 'shop' : 'cpse',
      budgetPaise: row.budget_paise,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      isActive: row.is_active,
      state: stateOf(row),
      spent: { paise: spent, remainingPaise: Math.max(row.budget_paise - spent, 0), uses: s?.uses ?? 0, customers: s?.customers ?? 0 },
      coupons: (coupons ?? []).filter((c) => c.coupon_campaign_id === row.id).map((c) => ({ id: c.id, code: c.code, title: c.title, isActive: c.is_active })),
      createdAt: row.created_at,
    };
  });
}

async function load(id) {
  const { data, error } = await supabaseAdmin.from('coupon_campaigns').select(COLUMNS).eq('id', id).maybeSingle();
  fail(error, 'Could not load the campaign.');
  return data;
}

function checkWindow(startsAt, endsAt, { creating }) {
  if (creating && Date.parse(startsAt) < Date.now() - 5 * 60_000) throw unprocessable('INVALID_CAMPAIGN', 'A campaign cannot start in the past.');
  if (Date.parse(endsAt) <= Date.parse(startsAt)) throw unprocessable('INVALID_CAMPAIGN', 'The end must be after the start.');
  if (Date.parse(endsAt) - Date.parse(startsAt) > 366 * 86_400_000) throw unprocessable('INVALID_CAMPAIGN', 'A campaign can run for at most a year.');
}

/** Checked before anything is saved: same scope only (the shop's own, or CPSE ones), never personal coupons, not in another campaign. */
async function checkCoupons({ storeId, campaignId = null }, couponIds) {
  const ids = [...new Set(couponIds ?? [])];
  if (!ids.length) return ids;
  const { data, error } = await supabaseAdmin.from('coupons').select('id, store_id, customer_id, coupon_campaign_id').in('id', ids);
  fail(error, 'Could not load the coupons.');
  const ok = (data ?? []).filter((c) => (c.store_id ?? null) === (storeId ?? null) && !c.customer_id);
  if (ok.length !== ids.length) throw unprocessable('INVALID_CAMPAIGN', storeId ? 'Choose your own shop’s coupons.' : 'Choose CPSE coupons.');
  if (ok.some((c) => c.coupon_campaign_id && c.coupon_campaign_id !== campaignId)) {
    throw conflict('A coupon can be in one campaign at a time. Take it out of the other campaign first.');
  }
  return ids;
}

/**
 * Put exactly these coupons in the campaign. Joins first (only coupons in no
 * other campaign, so two admins cannot both take one), then lets go of the
 * rest: if the second step fails, extra coupons stay capped rather than free.
 */
async function setCoupons(campaign, ids) {
  if (ids.length) {
    const { data, error } = await supabaseAdmin
      .from('coupons')
      .update({ coupon_campaign_id: campaign.id })
      .in('id', ids)
      .or(`coupon_campaign_id.is.null,coupon_campaign_id.eq.${campaign.id}`)
      .select('id');
    fail(error, 'Could not update the coupons.');
    if ((data ?? []).length !== ids.length) throw conflict('A coupon was just added to another campaign. Reload and try again.');
  }
  let clear = supabaseAdmin.from('coupons').update({ coupon_campaign_id: null }).eq('coupon_campaign_id', campaign.id);
  if (ids.length) clear = clear.not('id', 'in', `(${ids.join(',')})`);
  const { error: clearError } = await clear;
  fail(clearError, 'Could not update the coupons.');
}

// ── Lists, create, change ───────────────────────────────────────────────────

export async function list({ storeId = null } = {}) {
  let query = supabaseAdmin.from('coupon_campaigns').select(COLUMNS).order('starts_at', { ascending: false }).limit(200);
  query = storeId ? query.eq('store_id', storeId) : query.is('store_id', null);
  const { data, error } = await query;
  if (error && MISSING.has(error.code)) return { campaigns: [], ready: false };
  fail(error, 'Could not load campaigns.');
  return { campaigns: await present(data ?? []), ready: true };
}

async function create({ storeId, createdByType, createdBy }, input) {
  checkWindow(input.startsAt, input.endsAt, { creating: true });
  const ids = await checkCoupons({ storeId }, input.couponIds);
  const { data, error } = await supabaseAdmin
    .from('coupon_campaigns')
    .insert({ name: input.name, store_id: storeId, budget_paise: input.budgetPaise, starts_at: input.startsAt, ends_at: input.endsAt, created_by_type: createdByType, created_by: createdBy })
    .select(COLUMNS)
    .single();
  fail(error, 'Could not save the campaign.');
  if (ids.length) await setCoupons(data, ids);
  return data;
}

async function change(row, input) {
  const now = new Date();
  if (new Date(row.ends_at) <= now) {
    // Ended: its coupons can only be let go, so they can run alone or join another campaign.
    if (Object.keys(input).some((k) => k !== 'couponIds')) throw conflict('This campaign has ended: you can only take coupons out of it.');
    const { data } = await supabaseAdmin.from('coupons').select('id').eq('coupon_campaign_id', row.id);
    const current = new Set((data ?? []).map((c) => c.id));
    if (input.couponIds.some((id) => !current.has(id))) throw conflict('This campaign has ended: coupons cannot join it.');
  }
  if (new Date(row.starts_at) <= now && input.startsAt !== undefined) throw conflict('This campaign has started: its start cannot change.');
  const startsAt = input.startsAt ?? row.starts_at;
  const endsAt = input.endsAt ?? row.ends_at;
  if (input.startsAt !== undefined || input.endsAt !== undefined) {
    checkWindow(startsAt, endsAt, { creating: input.startsAt !== undefined });
    if (Date.parse(endsAt) <= now.getTime()) throw unprocessable('INVALID_CAMPAIGN', 'To end a campaign now, switch it off.');
  }
  const patch = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.startsAt !== undefined) patch.starts_at = input.startsAt;
  if (input.endsAt !== undefined) patch.ends_at = input.endsAt;
  if (input.isActive !== undefined) patch.is_active = input.isActive;
  if (input.budgetPaise !== undefined) {
    // Uses already applied stay; a lower budget only stops new ones (the database checks each use).
    const [current] = await present([row]);
    if (input.budgetPaise < current.spent.paise) throw unprocessable('INVALID_CAMPAIGN', `The budget cannot go below the ${(current.spent.paise / 100).toFixed(2)} rupees already given.`);
    patch.budget_paise = input.budgetPaise;
  }
  let saved = row;
  if (Object.keys(patch).length) {
    const { data, error } = await supabaseAdmin.from('coupon_campaigns').update(patch).eq('id', row.id).select(COLUMNS).single();
    fail(error, 'Could not save the campaign.');
    saved = data;
  }
  if (input.couponIds !== undefined) await setCoupons(saved, await checkCoupons({ storeId: row.store_id, campaignId: row.id }, input.couponIds));
  return { saved, patch };
}

export async function adminCreate(admin, input) {
  const row = await create({ storeId: null, createdByType: 'admin', createdBy: admin.id }, input);
  await recordAdminAction(admin, { action: 'coupon_campaign_created', targetType: 'coupon_campaign', targetId: row.id, targetLabel: row.name, details: { budgetPaise: row.budget_paise, couponIds: input.couponIds ?? [] } });
  return { campaign: (await present([row]))[0] };
}

export async function adminUpdate(admin, id, input) {
  const row = await load(id);
  if (!row || row.store_id) throw notFound('Campaign');
  const { saved, patch } = await change(row, input);
  await recordAdminAction(admin, { action: 'coupon_campaign_changed', targetType: 'coupon_campaign', targetId: row.id, targetLabel: saved.name, details: { ...patch, ...(input.couponIds ? { couponIds: input.couponIds } : {}) } });
  return { campaign: (await present([saved]))[0] };
}

export async function storeCreate(store, merchantId, input) {
  const row = await create({ storeId: store.id, createdByType: 'merchant', createdBy: merchantId }, input);
  return { campaign: (await present([row]))[0] };
}

export async function storeUpdate(store, id, input) {
  const row = await load(id);
  if (!row || row.store_id !== store.id) throw notFound('Campaign');
  const { saved } = await change(row, input);
  return { campaign: (await present([saved]))[0] };
}

// ── For checkout ────────────────────────────────────────────────────────────

/**
 * Whether a coupon's campaign still lets it give `amountPaise` now: null if
 * fine (or no campaign, or migration 0061 not run yet), else 'campaign_over'
 * or 'budget_used'. Advisory: the database checks again, under a lock, when
 * the order is placed.
 */
export async function campaignBlock(couponId, amountPaise, now = new Date()) {
  const { data: coupon, error } = await supabaseAdmin.from('coupons').select('coupon_campaign_id').eq('id', couponId).maybeSingle();
  if (error || !coupon?.coupon_campaign_id) return null;
  const row = await load(coupon.coupon_campaign_id).catch(() => null);
  if (!row) return null;
  if (stateOf(row, now) !== 'running') return 'campaign_over';
  if (amountPaise <= 0) return null;
  return (row.spent_paise ?? 0) + amountPaise > row.budget_paise ? 'budget_used' : null;
}
