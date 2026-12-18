import { supabaseAdmin } from '../../lib/supabase.js';
import { conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { recordAdminAction } from '../admin/adminLog.js';
import { getSettings } from './rewards.service.js';
import { findActiveStoreBySlug } from '../stores/store.service.js';

/**
 * Coin campaigns (migration 0060, spec §3.8): extra CPSE coins on orders
 * placed while a campaign runs, up to a coin budget.
 *
 * The database gives the coins when an order completes (earn_platform_coins,
 * under a lock on the campaign) and records each grant with its value and who
 * pays. This module creates, changes and reports campaigns:
 *   CPSE campaigns: admins, for all shops or some shop types or cities;
 *   shop campaigns: a shop, for itself, paid by the shop.
 * Once a campaign has started, only its name, description, end, budget and
 * on/off can change, so customers get what was promised; a shop can then only
 * raise its budget, and an order placed before a switch-off still gets its
 * coins. A shop's campaign gives nothing until CPSE approves it (the shop pays
 * for real CPSE coins and settlement is not automatic yet); changing its offer,
 * budget or dates asks for approval again.
 */

const MISSING = new Set(['42P01', 'PGRST205', '42883', 'PGRST202']);
const notReady = () => conflict('Campaigns need database migration 0060. Ask the project owner to run it.');
const fail = (error, message) => {
  if (!error) return;
  if (MISSING.has(error.code)) throw notReady();
  throw internal(message);
};

const COLUMNS = 'id, name, description, kind, multiplier, bonus_coins, min_order_paise, shop_categories, cities, store_id, budget_coins, max_per_customer, starts_at, ends_at, is_active, paused_at, approved_at, created_by_type, created_at, updated_at';

function stateOf(row, now = new Date()) {
  if (new Date(row.ends_at) <= now) return 'ended';
  if (!row.is_active) return 'paused';
  if (row.store_id && !row.approved_at) return 'awaiting_approval';
  if (new Date(row.starts_at) > now) return 'upcoming';
  return 'running';
}

function toCampaign(row, stats, storeNames = new Map()) {
  const s = stats.get(row.id);
  const spent = s ? s.coins_given - s.coins_taken_back : 0;
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    kind: row.kind,
    multiplier: row.multiplier == null ? null : Number(row.multiplier),
    bonusCoins: row.bonus_coins ?? null,
    minOrderPaise: row.min_order_paise,
    shopCategories: row.shop_categories ?? null,
    cities: row.cities ?? null,
    store: row.store_id ? { id: row.store_id, name: storeNames.get(row.store_id) ?? null } : null,
    fundedBy: row.store_id ? 'shop' : 'cpse',
    budgetCoins: row.budget_coins,
    maxPerCustomer: row.max_per_customer ?? null,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    isActive: row.is_active,
    approved: row.store_id ? Boolean(row.approved_at) : true,
    state: stateOf(row),
    spent: {
      coins: spent,
      remainingCoins: Math.max(row.budget_coins - spent, 0),
      // What the coins given (less those refunds took back) were worth when given.
      valuePaise: s ? Number(s.value_paise) - Number(s.value_taken_back_paise) : 0,
      customers: s?.customers ?? 0,
      orders: s?.orders ?? 0,
    },
    createdAt: row.created_at,
  };
}

async function statsFor(ids) {
  if (!ids.length) return new Map();
  const { data, error } = await supabaseAdmin.rpc('reward_campaign_stats', { p_campaign_ids: ids });
  fail(error, 'Could not load campaign spending.');
  return new Map((data ?? []).map((r) => [r.campaign_id, r]));
}

async function present(rows) {
  const storeIds = [...new Set(rows.map((r) => r.store_id).filter(Boolean))];
  const [stats, stores] = await Promise.all([
    statsFor(rows.map((r) => r.id)),
    storeIds.length ? supabaseAdmin.from('stores').select('id, name').in('id', storeIds) : { data: [] },
  ]);
  const names = new Map((stores.data ?? []).map((s) => [s.id, s.name]));
  return rows.map((r) => toCampaign(r, stats, names));
}

async function load(id) {
  const { data, error } = await supabaseAdmin.from('reward_campaigns').select(COLUMNS).eq('id', id).maybeSingle();
  fail(error, 'Could not load the campaign.');
  return data;
}

const cleanCities = (list) => (list?.length ? [...new Set(list.map((c) => c.trim().toLowerCase()).filter(Boolean))] : null);

function checkWindow(startsAt, endsAt, { creating }) {
  const now = Date.now();
  if (creating && Date.parse(startsAt) < now - 5 * 60_000) throw unprocessable('INVALID_CAMPAIGN', 'A campaign cannot start in the past.');
  if (Date.parse(endsAt) <= Date.parse(startsAt)) throw unprocessable('INVALID_CAMPAIGN', 'The end must be after the start.');
  if (Date.parse(endsAt) - Date.parse(startsAt) > 366 * 86_400_000) throw unprocessable('INVALID_CAMPAIGN', 'A campaign can run for at most a year.');
}

function shape(input) {
  if (input.kind === 'multiplier' && input.multiplier == null) throw unprocessable('INVALID_CAMPAIGN', 'Say how many times the normal coins (for example 2 for double).');
  if (input.kind === 'bonus' && input.bonusCoins == null) throw unprocessable('INVALID_CAMPAIGN', 'Say how many bonus coins each order gets.');
  return {
    kind: input.kind,
    multiplier: input.kind === 'multiplier' ? input.multiplier : null,
    bonus_coins: input.kind === 'bonus' ? input.bonusCoins : null,
  };
}

async function programmeOn() {
  const settings = await getSettings();
  if (!settings.isActive) throw unprocessable('INVALID_CAMPAIGN', 'CPSE coins are switched off, so a campaign would give nothing. Turn coins on first.');
  return settings;
}

// ── Lists ───────────────────────────────────────────────────────────────────

/** `state`: running | upcoming | ended | paused | awaiting_approval | all. `scope`: cpse | shops | all. */
async function list({ storeId = null, scope = 'all', state = 'all' } = {}) {
  let query = supabaseAdmin.from('reward_campaigns').select(COLUMNS).order('starts_at', { ascending: false }).limit(200);
  if (storeId) query = query.eq('store_id', storeId);
  else if (scope === 'cpse') query = query.is('store_id', null);
  else if (scope === 'shops') query = query.not('store_id', 'is', null);
  const { data, error } = await query;
  if (error && MISSING.has(error.code)) return { campaigns: [], ready: false };
  fail(error, 'Could not load campaigns.');
  const campaigns = await present(data ?? []);
  return { campaigns: state === 'all' ? campaigns : campaigns.filter((c) => c.state === state), ready: true };
}

export const adminList = (query) => list(query);
export const storeList = (store) => list({ storeId: store.id });

// ── Create and change ───────────────────────────────────────────────────────

async function insert(row) {
  const { data, error } = await supabaseAdmin.from('reward_campaigns').insert(row).select(COLUMNS).single();
  fail(error, 'Could not save the campaign.');
  return data;
}

/** `POST /admin/rewards/campaigns`: a CPSE campaign, paid by CPSE. */
export async function adminCreate(admin, input) {
  await programmeOn();
  checkWindow(input.startsAt, input.endsAt, { creating: true });
  const row = await insert({
    name: input.name, description: input.description ?? null, ...shape(input),
    min_order_paise: input.minOrderPaise ?? 0,
    shop_categories: input.shopCategories?.length ? input.shopCategories : null,
    cities: cleanCities(input.cities),
    budget_coins: input.budgetCoins, max_per_customer: input.maxPerCustomer ?? null,
    starts_at: input.startsAt, ends_at: input.endsAt, is_active: true,
    created_by_type: 'admin', created_by: admin.id,
  });
  await recordAdminAction(admin, { action: 'reward_campaign_created', targetType: 'reward_campaign', targetId: row.id, targetLabel: row.name, details: { budgetCoins: row.budget_coins, kind: row.kind } });
  return { campaign: (await present([row]))[0] };
}

/** `POST /merchant/stores/:storeId/campaigns`: the shop's own campaign, paid by the shop. */
export async function storeCreate(store, userId, input) {
  const settings = await programmeOn();
  const { data: shop, error } = await supabaseAdmin.from('stores').select('shop_category').eq('id', store.id).maybeSingle();
  fail(error, 'Could not load the shop.');
  if (shop?.shop_category && settings.excludedShopCategories.includes(shop.shop_category)) {
    throw unprocessable('INVALID_CAMPAIGN', 'Orders from this type of shop do not earn CPSE coins, so a campaign would give nothing.');
  }
  const { data: part } = await supabaseAdmin.from('store_reward_participation').select('accepts_coins').eq('store_id', store.id).maybeSingle();
  if (part && part.accepts_coins === false) throw unprocessable('INVALID_CAMPAIGN', 'Turn on CPSE coins for your shop before running a coin campaign.');
  checkWindow(input.startsAt, input.endsAt, { creating: true });
  const row = await insert({
    name: input.name, description: input.description ?? null, ...shape(input),
    min_order_paise: input.minOrderPaise ?? 0,
    store_id: store.id,
    budget_coins: input.budgetCoins, max_per_customer: input.maxPerCustomer ?? null,
    starts_at: input.startsAt, ends_at: input.endsAt, is_active: true,
    created_by_type: 'merchant', created_by: userId,
  });
  return { campaign: (await present([row]))[0] };
}

const LOCKED_ONCE_STARTED = ['kind', 'multiplier', 'bonusCoins', 'minOrderPaise', 'shopCategories', 'cities', 'maxPerCustomer', 'startsAt'];

async function change(row, input) {
  const now = new Date();
  if (new Date(row.ends_at) <= now) throw conflict('This campaign has ended and cannot be changed.');
  const started = new Date(row.starts_at) <= now;
  if (started) {
    const locked = LOCKED_ONCE_STARTED.filter((k) => input[k] !== undefined);
    if (locked.length) throw conflict(`This campaign has started: only its name, description, end, budget and on/off can change (not ${locked.join(', ')}).`);
  }
  const startsAt = input.startsAt ?? row.starts_at;
  const endsAt = input.endsAt ?? row.ends_at;
  if (input.startsAt !== undefined || input.endsAt !== undefined) {
    checkWindow(startsAt, endsAt, { creating: input.startsAt !== undefined });
    if (Date.parse(endsAt) <= now.getTime()) throw unprocessable('INVALID_CAMPAIGN', 'To end a campaign now, switch it off.');
  }
  const patch = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.description !== undefined) patch.description = input.description;
  if (input.kind !== undefined || input.multiplier !== undefined || input.bonusCoins !== undefined) {
    const kind = input.kind ?? row.kind;
    const same = kind === row.kind;
    Object.assign(patch, shape({
      kind,
      multiplier: input.multiplier ?? (same && row.multiplier != null ? Number(row.multiplier) : undefined),
      bonusCoins: input.bonusCoins ?? (same ? row.bonus_coins ?? undefined : undefined),
    }));
  }
  if (input.minOrderPaise !== undefined) patch.min_order_paise = input.minOrderPaise;
  if (input.shopCategories !== undefined) patch.shop_categories = input.shopCategories?.length ? input.shopCategories : null;
  if (input.cities !== undefined) patch.cities = cleanCities(input.cities);
  if (input.maxPerCustomer !== undefined) patch.max_per_customer = input.maxPerCustomer;
  if (input.startsAt !== undefined) patch.starts_at = input.startsAt;
  if (input.endsAt !== undefined) patch.ends_at = input.endsAt;
  if (input.isActive !== undefined && input.isActive !== row.is_active) {
    patch.is_active = input.isActive;
    patch.paused_at = input.isActive ? null : now.toISOString();
  }
  if (input.budgetCoins !== undefined) {
    const spent = (await present([row]))[0].spent.coins;
    if (input.budgetCoins < spent) throw unprocessable('INVALID_CAMPAIGN', `The budget cannot go below the ${spent} coins already given.`);
    patch.budget_coins = input.budgetCoins;
  }
  const { data, error } = await supabaseAdmin.from('reward_campaigns').update(patch).eq('id', row.id).select(COLUMNS).single();
  fail(error, 'Could not save the campaign.');
  return { row: data, patch };
}

/** `PATCH /admin/rewards/campaigns/:id`: CPSE campaigns fully; a shop's campaign can only be approved, or switched off or on. */
export async function adminUpdate(admin, id, input) {
  const row = await load(id);
  if (!row) throw notFound('Campaign');
  const { approved, ...rest } = input;
  if (approved !== undefined && !row.store_id) throw conflict('Only a shop’s campaign needs approval.');
  if (row.store_id && Object.keys(rest).some((k) => k !== 'isActive')) {
    throw conflict('This is a shop’s own campaign: CPSE can only approve it, or switch it off or on.');
  }
  let { row: saved, patch } = Object.keys(rest).length ? await change(row, rest) : { row, patch: {} };
  if (approved !== undefined && Boolean(saved.approved_at) !== approved) {
    if (new Date(saved.ends_at) <= new Date()) throw conflict('This campaign has ended.');
    const approval = approved ? { approved_at: new Date().toISOString(), approved_by: admin.id } : { approved_at: null, approved_by: null };
    const { data, error } = await supabaseAdmin.from('reward_campaigns').update(approval).eq('id', row.id).select(COLUMNS).single();
    fail(error, 'Could not save the campaign.');
    saved = data;
    patch = { ...patch, approved };
  }
  await recordAdminAction(admin, { action: 'reward_campaign_changed', targetType: 'reward_campaign', targetId: row.id, targetLabel: saved.name, details: patch });
  return { campaign: (await present([saved]))[0] };
}

/** `PATCH /merchant/stores/:storeId/campaigns/:id`: the shop's own only (anything else is a 404). */
export async function storeUpdate(store, id, input) {
  const row = await load(id);
  if (!row || row.store_id !== store.id) throw notFound('Campaign');
  if (input.isActive === true && !row.is_active) {
    // A shop cannot switch back on a campaign CPSE switched off: CPSE's word stands.
    const { data } = await supabaseAdmin.from('admin_actions').select('details').eq('target_type', 'reward_campaign').eq('target_id', row.id)
      .order('created_at', { ascending: false }).limit(1);
    if (data?.[0]?.details?.is_active === false) throw conflict('CPSE switched this campaign off. Contact CPSE support to switch it back on.');
  }
  const started = new Date(row.starts_at) <= new Date();
  if (started && input.budgetCoins !== undefined && input.budgetCoins < row.budget_coins) {
    throw unprocessable('INVALID_CAMPAIGN', 'Once a campaign has started, its budget can only go up, so customers who ordered get what was promised.');
  }
  let { row: saved } = await change(row, input);
  // A new offer, budget or dates needs CPSE's approval again.
  const RESET = ['kind', 'multiplier', 'bonusCoins', 'minOrderPaise', 'budgetCoins', 'maxPerCustomer', 'startsAt', 'endsAt'];
  if (saved.approved_at && RESET.some((k) => input[k] !== undefined)) {
    const { data, error } = await supabaseAdmin.from('reward_campaigns').update({ approved_at: null, approved_by: null }).eq('id', row.id).select(COLUMNS).single();
    fail(error, 'Could not save the campaign.');
    saved = data;
  }
  return { campaign: (await present([saved]))[0] };
}

// ── For customers ───────────────────────────────────────────────────────────

/** `GET /stores/:slug/campaigns`: coin campaigns running now that cover this shop. */
export async function forStorePage(slug) {
  const store = await findActiveStoreBySlug(slug);
  if (!store) throw notFound('Store');
  return running({ storeId: store.id });
}

/** Campaigns running now (for a shop, the ones that cover it). */
export async function running({ storeId } = {}) {
  const settings = await getSettings().catch(() => null);
  if (!settings?.isActive) return { campaigns: [] };
  const nowIso = new Date().toISOString();
  let query = supabaseAdmin.from('reward_campaigns').select(COLUMNS).eq('is_active', true).lte('starts_at', nowIso).gt('ends_at', nowIso).limit(100);
  let store = null;
  if (storeId) {
    const { data } = await supabaseAdmin.from('stores').select('id, shop_category, city').eq('id', storeId).maybeSingle();
    if (!data) return { campaigns: [] };
    store = data;
    if (settings.excludedShopCategories.includes(store.shop_category)) return { campaigns: [] };
    query = query.or(`store_id.is.null,store_id.eq.${store.id}`);
  } else {
    query = query.is('store_id', null);
  }
  const { data, error } = await query;
  if (error) return { campaigns: [] };
  const city = store?.city?.trim().toLowerCase() ?? null;
  const covering = (data ?? []).filter((c) => (!c.store_id || c.approved_at) && (!store || ((!c.shop_categories || c.shop_categories.includes(store.shop_category)) && (!c.cities || c.cities.includes(city)))));
  const stats = await statsFor(covering.map((c) => c.id)).catch(() => new Map());
  return {
    campaigns: covering
      .map((c) => toCampaign(c, stats))
      .filter((c) => c.spent.remainingCoins > 0)
      .map((c) => ({
        id: c.id, name: c.name, description: c.description, kind: c.kind, multiplier: c.multiplier, bonusCoins: c.bonusCoins,
        minOrderPaise: c.minOrderPaise, endsAt: c.endsAt, shopCategories: c.shopCategories, cities: c.cities,
        storeId: c.store?.id ?? null, maxPerCustomer: c.maxPerCustomer,
      })),
  };
}
