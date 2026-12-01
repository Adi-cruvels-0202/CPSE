import crypto from 'node:crypto';
import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { escapeSearchTerm } from '../stores/store.service.js';
import { recordAdminAction } from '../admin/adminLog.js';

/**
 * Platform rewards (migration 0050): every customer's CPSE coin wallet, its
 * ledger, the earning rules and the admin's wallet tools.
 *
 * The database is the only writer of balances (post_reward_entry, under a
 * row lock, with an idempotency key); this module reads, validates and
 * records who did what. Coins are earned by the database itself when an
 * order completes, and taken back when money on such an order is refunded.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

// ── Settings ────────────────────────────────────────────────────────────────

const toSettings = (row) => ({
  isActive: row.is_active,
  earnCoinsPer100: row.earn_coins_per_100,
  coinValuePaise: row.coin_value_paise,
  minOrderPaiseToEarn: row.min_order_paise_to_earn,
  maxCoinsPerOrder: row.max_coins_per_order ?? null,
  firstOrderBonus: row.first_order_bonus,
  milestoneOrders: row.milestone_orders ?? null,
  milestoneBonus: row.milestone_bonus,
  pendingDays: row.pending_days,
  expiryDays: row.expiry_days ?? null,
  excludedShopCategories: row.excluded_shop_categories ?? [],
  updatedAt: row.updated_at,
});

async function settingsRow() {
  const { data, error } = await supabaseAdmin.from('reward_settings').select('*').eq('id', true).maybeSingle();
  fail(error, 'Could not load the reward settings.');
  if (data) return data;
  // The one settings row is created by the migration; if it is ever missing,
  // recreate it with the defaults (programme off) rather than fail.
  const { error: insertError } = await supabaseAdmin.from('reward_settings').upsert({ id: true }, { onConflict: 'id', ignoreDuplicates: true });
  fail(insertError, 'Could not create the reward settings.');
  const again = await supabaseAdmin.from('reward_settings').select('*').eq('id', true).maybeSingle();
  fail(again.error, 'Could not load the reward settings.');
  if (!again.data) throw internal('Reward settings are missing.');
  return again.data;
}

export const getSettings = async () => toSettings(await settingsRow());

const COLUMN = {
  isActive: 'is_active',
  earnCoinsPer100: 'earn_coins_per_100',
  coinValuePaise: 'coin_value_paise',
  minOrderPaiseToEarn: 'min_order_paise_to_earn',
  maxCoinsPerOrder: 'max_coins_per_order',
  firstOrderBonus: 'first_order_bonus',
  milestoneOrders: 'milestone_orders',
  milestoneBonus: 'milestone_bonus',
  pendingDays: 'pending_days',
  expiryDays: 'expiry_days',
  excludedShopCategories: 'excluded_shop_categories',
};

export async function updateSettings(admin, input) {
  const before = toSettings(await settingsRow());
  const patch = { updated_by: admin.id };
  for (const [key, column] of Object.entries(COLUMN)) if (input[key] !== undefined) patch[column] = input[key];
  // A milestone needs both parts; turning it off clears both.
  if (input.milestoneOrders === null) patch.milestone_bonus = 0;

  const { data, error } = await supabaseAdmin.from('reward_settings').update(patch).eq('id', true).select('*').maybeSingle();
  if (error?.code === '23514') {
    throw unprocessable('INVALID_REWARD_SETTINGS', 'These settings are not allowed together. A milestone needs both the order count (2 or more) and a bonus.');
  }
  fail(error, 'Could not save the reward settings.');
  const after = toSettings(data);

  const changed = Object.keys(COLUMN).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  if (changed.length) {
    await recordAdminAction(admin, {
      action: 'reward_settings_changed',
      targetType: 'settings',
      targetLabel: 'Reward rules',
      details: Object.fromEntries(changed.map((key) => [key, { from: before[key], to: after[key] }])),
    });
  }
  return after;
}

// ── Wallets ─────────────────────────────────────────────────────────────────

const EMPTY = { available: 0, pending: 0, reserved: 0, lifetime_earned: 0, lifetime_redeemed: 0, lifetime_expired: 0 };

const toWallet = (row, coinValuePaise) => {
  const w = row ?? EMPTY;
  return {
    available: w.available,
    pending: w.pending,
    reserved: w.reserved,
    lifetimeEarned: w.lifetime_earned,
    lifetimeRedeemed: w.lifetime_redeemed,
    lifetimeExpired: w.lifetime_expired,
    // What the usable coins are worth today, at the current conversion.
    availableValuePaise: Math.max(w.available, 0) * coinValuePaise,
    redemptionSuspended: Boolean(row?.redemption_suspended_at),
    redemptionSuspendedReason: row?.redemption_suspended_reason ?? null,
  };
};

const LABEL = {
  earn: 'Earned',
  bonus: 'Bonus',
  mature: 'Ready to use',
  reversal: 'Taken back after a refund',
  expire: 'Expired',
  adjust_credit: 'Added by CPSE',
  adjust_debit: 'Removed by CPSE',
  reserve: 'Held',
  release: 'Returned',
  redeem: 'Used',
};
// How each kind moves the usable balance, for the history (+, −, or 0 when it
// only moves coins between pending and available).
const SIGN = { earn: 1, bonus: 1, mature: 0, reversal: -1, expire: -1, adjust_credit: 1, adjust_debit: -1, reserve: -1, release: 1, redeem: -1 };

async function enrich(rows) {
  const orderIds = [...new Set(rows.map((r) => r.order_id).filter(Boolean))];
  const storeIds = [...new Set(rows.map((r) => r.store_id).filter(Boolean))];
  const [orders, stores] = await Promise.all([
    orderIds.length ? supabaseAdmin.from('orders').select('id, order_number').in('id', orderIds) : { data: [] },
    storeIds.length ? supabaseAdmin.from('stores').select('id, name').in('id', storeIds) : { data: [] },
  ]);
  const orderNo = new Map((orders.data ?? []).map((o) => [o.id, o.order_number]));
  const storeName = new Map((stores.data ?? []).map((s) => [s.id, s.name]));
  return rows.map((r) => {
    // Earned into "pending" (the return window) rather than straight to usable.
    const pending = (r.kind === 'earn' || r.kind === 'bonus') && Boolean(r.available_at) && new Date(r.available_at) > new Date(r.created_at);
    return {
    id: r.id,
    kind: r.kind,
    label: LABEL[r.kind] ?? r.kind,
    coins: r.coins,
    // Signed change to the usable balance: pending earnings show 0 until
    // they become usable ("mature"), which then shows the +.
    change: pending ? 0 : r.kind === 'mature' ? r.coins : SIGN[r.kind] * r.coins,
    pending,
    availableAfter: r.available_after,
    pendingAfter: r.pending_after,
    reason: r.reason,
    order: r.order_id ? { id: r.order_id, orderNumber: orderNo.get(r.order_id) ?? null } : null,
    store: r.store_id ? { id: r.store_id, name: storeName.get(r.store_id) ?? null } : null,
    availableAt: r.available_at ?? null,
    expiresAt: r.expires_at ?? null,
    byAdmin: r.created_by_type === 'admin',
    at: r.created_at,
    };
  });
}

async function walletRow(customerId) {
  const { data, error } = await supabaseAdmin.from('reward_wallets').select('*').eq('customer_id', customerId).maybeSingle();
  fail(error, 'Could not load the wallet.');
  return data ?? null;
}

/** Coins that lapse in the next 30 days, oldest first (an estimate the customer can act on). */
async function expiringSoon(customerId, available) {
  if (available <= 0) return null;
  const soon = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const { data, error } = await supabaseAdmin
    .from('reward_ledger')
    .select('coins, expires_at')
    .eq('customer_id', customerId)
    .in('kind', ['earn', 'bonus'])
    .not('expires_at', 'is', null)
    .gt('expires_at', new Date().toISOString())
    .lte('expires_at', soon)
    .order('expires_at', { ascending: true })
    .limit(1);
  fail(error, 'Could not load the wallet.');
  const next = data?.[0];
  return next ? { coins: Math.min(next.coins, available), on: next.expires_at } : null;
}

/** `GET /me/rewards` — the customer's wallet and how coins work right now. */
export async function myRewards(customerId) {
  const [settings, row] = await Promise.all([getSettings(), walletRow(customerId)]);
  const wallet = toWallet(row, settings.coinValuePaise);
  return {
    wallet: { ...wallet, expiringSoon: await expiringSoon(customerId, wallet.available) },
    programme: {
      isActive: settings.isActive,
      earnCoinsPer100: settings.earnCoinsPer100,
      coinValuePaise: settings.coinValuePaise,
      firstOrderBonus: settings.firstOrderBonus,
      milestoneOrders: settings.milestoneOrders,
      milestoneBonus: settings.milestoneBonus,
      pendingDays: settings.pendingDays,
      expiryDays: settings.expiryDays,
      minOrderPaiseToEarn: settings.minOrderPaiseToEarn,
    },
  };
}

async function ledgerPage(customerId, { page = 1, limit = 20 }) {
  const from = (page - 1) * limit;
  const { data, error, count } = await supabaseAdmin
    .from('reward_ledger')
    .select('*', { count: 'exact' })
    .eq('customer_id', customerId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(from, from + limit - 1);
  fail(error, 'Could not load the coin history.');
  return { entries: await enrich(data ?? []), total: count ?? 0 };
}

/** `GET /me/rewards/ledger` — how each coin was earned and spent. */
export const myLedger = (customerId, query) => ledgerPage(customerId, query);

/** Coins this order earned (for the order page and receipt). */
export async function coinsForOrder(orderId) {
  // Extra information only: whatever goes wrong here must never fail the order page.
  try {
    const { data, error } = await supabaseAdmin.from('reward_ledger').select('kind, coins').eq('order_id', orderId);
    if (error) throw error;
    const earned = (data ?? []).filter((r) => r.kind === 'earn' || r.kind === 'bonus').reduce((t, r) => t + r.coins, 0);
    const reversed = (data ?? []).filter((r) => r.kind === 'reversal').reduce((t, r) => t + r.coins, 0);
    return earned || reversed ? { earned, reversed } : null;
  } catch (error) {
    logger.warn('could not load coins for an order', { orderId, reason: error?.message ?? String(error) });
    return null;
  }
}

// ── Admin ───────────────────────────────────────────────────────────────────

/** `GET /admin/rewards/wallets` — customers by name, email or phone, with their wallets. */
export async function listWallets({ search, page = 1, limit = 20 }) {
  const from = (page - 1) * limit;
  let query = supabaseAdmin.from('customers').select('id, email, full_name, phone', { count: 'exact' });
  if (search) {
    const term = escapeSearchTerm(search);
    query = query.or(`email.ilike.%${term}%,full_name.ilike.%${term}%,phone.ilike.%${term}%`);
  } else {
    // Without a search, the customers who have a wallet, most recent first.
    const { data: wallets, error, count } = await supabaseAdmin
      .from('reward_wallets')
      .select('*', { count: 'exact' })
      .order('updated_at', { ascending: false })
      .range(from, from + limit - 1);
    fail(error, 'Could not load wallets.');
    const ids = (wallets ?? []).map((w) => w.customer_id);
    const { data: people } = ids.length ? await supabaseAdmin.from('customers').select('id, email, full_name, phone').in('id', ids) : { data: [] };
    const byId = new Map((people ?? []).map((p) => [p.id, p]));
    const settings = await getSettings();
    return {
      wallets: (wallets ?? []).map((w) => ({ customer: toPerson(byId.get(w.customer_id), w.customer_id), wallet: toWallet(w, settings.coinValuePaise) })),
      total: count ?? 0,
    };
  }
  const { data: people, error, count } = await query.order('created_at', { ascending: false }).range(from, from + limit - 1);
  fail(error, 'Could not search customers.');
  const ids = (people ?? []).map((p) => p.id);
  const { data: wallets } = ids.length ? await supabaseAdmin.from('reward_wallets').select('*').in('customer_id', ids) : { data: [] };
  const byId = new Map((wallets ?? []).map((w) => [w.customer_id, w]));
  const settings = await getSettings();
  return {
    wallets: (people ?? []).map((p) => ({ customer: toPerson(p, p.id), wallet: toWallet(byId.get(p.id) ?? null, settings.coinValuePaise) })),
    total: count ?? 0,
  };
}

const toPerson = (p, id) => ({ id, email: p?.email ?? null, name: p?.full_name ?? null, phone: p?.phone ?? null });

async function customerRow(customerId) {
  const { data, error } = await supabaseAdmin.from('customers').select('id, email, full_name, phone').eq('id', customerId).maybeSingle();
  fail(error, 'Could not load the customer.');
  if (!data) throw notFound('Customer');
  return data;
}

/** `GET /admin/rewards/wallets/:customerId` — one wallet and its full history. */
export async function walletDetail(customerId, { page = 1, limit = 50 } = {}) {
  const [person, settings, row] = await Promise.all([customerRow(customerId), getSettings(), walletRow(customerId)]);
  const ledger = await ledgerPage(customerId, { page, limit });
  return { customer: toPerson(person, person.id), wallet: toWallet(row, settings.coinValuePaise), ...ledger };
}

/**
 * `POST /admin/rewards/wallets/:customerId/adjust` — a manual credit or debit,
 * always with a reason, logged. The idempotency key (the request's, or one
 * made here) means a double-click cannot apply it twice.
 */
export async function adjustCoins(admin, customerId, { coins, reason, idempotencyKey }) {
  const person = await customerRow(customerId);
  const kind = coins > 0 ? 'adjust_credit' : 'adjust_debit';
  const key = `adjust:${idempotencyKey ?? crypto.randomUUID()}`;
  const { data, error } = await supabaseAdmin.rpc('post_reward_entry', {
    p_customer_id: customerId,
    p_kind: kind,
    p_coins: Math.abs(coins),
    p_reason: reason,
    p_idempotency_key: key,
    p_created_by_type: 'admin',
    p_created_by_id: admin.id,
  });
  if (error) {
    const message = error.message ?? '';
    if (message.includes('INSUFFICIENT_COINS')) {
      throw new AppError(409, 'INSUFFICIENT_COINS', `This wallet has only ${message.split(':').pop()} usable coins; you cannot remove more than that.`);
    }
    logger.error('post_reward_entry failed', { message });
    throw internal('Could not adjust the coins.');
  }
  const result = Array.isArray(data) ? data[0] : data;
  if (!result?.replayed) {
    await recordAdminAction(admin, {
      action: coins > 0 ? 'reward_coins_credited' : 'reward_coins_debited',
      targetType: 'account',
      targetId: customerId,
      targetLabel: person.email,
      reason,
      details: { coins, entryId: result?.entry_id ?? null },
    });
  }
  return walletDetail(customerId);
}

/** `POST …/suspend` and `…/reinstate` — stop or allow redeeming (earning carries on). */
export async function setRedemptionSuspended(admin, customerId, { suspended, reason }) {
  const person = await customerRow(customerId);
  await supabaseAdmin.from('reward_wallets').upsert({ customer_id: customerId }, { onConflict: 'customer_id', ignoreDuplicates: true });
  const row = await walletRow(customerId);
  if (suspended && row?.redemption_suspended_at) throw conflict('Redemption is already suspended for this customer.');
  if (!suspended && !row?.redemption_suspended_at) throw conflict('Redemption is not suspended for this customer.');
  const { error } = await supabaseAdmin
    .from('reward_wallets')
    .update(suspended
      ? { redemption_suspended_at: new Date().toISOString(), redemption_suspended_reason: reason }
      : { redemption_suspended_at: null, redemption_suspended_reason: null })
    .eq('customer_id', customerId);
  fail(error, 'Could not update the wallet.');
  await recordAdminAction(admin, {
    action: suspended ? 'reward_redemption_suspended' : 'reward_redemption_reinstated',
    targetType: 'account',
    targetId: customerId,
    targetLabel: person.email,
    reason,
  });
  return walletDetail(customerId);
}

/** `GET /admin/rewards/summary` — coins issued, used, expired, and what is outstanding. */
export async function summary() {
  const [settings, ledger, wallets] = await Promise.all([
    getSettings(),
    supabaseAdmin.from('reward_ledger').select('kind, coins'),
    supabaseAdmin.from('reward_wallets').select('available, pending, reserved'),
  ]);
  fail(ledger.error, 'Could not load the rewards summary.');
  fail(wallets.error, 'Could not load the rewards summary.');
  const sum = (kinds) => (ledger.data ?? []).filter((r) => kinds.includes(r.kind)).reduce((t, r) => t + r.coins, 0);
  const outstanding = (wallets.data ?? []).reduce((t, w) => t + Math.max(w.available, 0) + w.pending + w.reserved, 0);
  return {
    isActive: settings.isActive,
    coinValuePaise: settings.coinValuePaise,
    issued: sum(['earn', 'bonus']),
    adjustedIn: sum(['adjust_credit']),
    adjustedOut: sum(['adjust_debit']),
    reversed: sum(['reversal']),
    expired: sum(['expire']),
    redeemed: sum(['redeem']),
    outstanding,
    // What the platform owes if every outstanding coin were used today.
    liabilityPaise: outstanding * settings.coinValuePaise,
    wallets: (wallets.data ?? []).length,
  };
}

// ── Jobs ────────────────────────────────────────────────────────────────────

export async function runMaturing({ now = new Date() } = {}) {
  const { data, error } = await supabaseAdmin.rpc('mature_reward_coins', { p_now: now.toISOString() });
  fail(error, 'Could not release pending coins.');
  return { matured: Array.isArray(data) ? data[0] : data };
}

export async function runExpiry({ now = new Date() } = {}) {
  const { data, error } = await supabaseAdmin.rpc('expire_reward_coins', { p_now: now.toISOString() });
  fail(error, 'Could not expire coins.');
  return { expired: Array.isArray(data) ? data[0] : data };
}
