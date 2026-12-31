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
  // Spending (migration 0052).
  redemptionEnabled: row.redemption_enabled ?? false,
  minRedeemCoins: row.min_redeem_coins ?? 0,
  maxRedeemPercent: row.max_redeem_percent ?? 20,
  maxRedeemCoinsPerOrder: row.max_redeem_coins_per_order ?? null,
  maxRedeemPaisePerOrder: row.max_redeem_paise_per_order ?? null,
  minOrderPaiseToRedeem: row.min_order_paise_to_redeem ?? 0,
  coinsStackWithCoupons: row.coins_stack_with_coupons ?? true,
  vouchersEnabled: row.vouchers_enabled ?? false,
  maxVouchersPerDay: row.max_vouchers_per_day === undefined ? 3 : row.max_vouchers_per_day,
  referralEnabled: row.referral_enabled ?? false,
  referrerBonus: row.referrer_bonus ?? 50,
  refereeBonus: row.referee_bonus ?? 25,
  referralMinOrderPaise: row.referral_min_order_paise ?? 0,
  maxReferralsPerCustomer: row.max_referrals_per_customer === undefined ? 50 : row.max_referrals_per_customer,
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
  redemptionEnabled: 'redemption_enabled',
  minRedeemCoins: 'min_redeem_coins',
  maxRedeemPercent: 'max_redeem_percent',
  maxRedeemCoinsPerOrder: 'max_redeem_coins_per_order',
  maxRedeemPaisePerOrder: 'max_redeem_paise_per_order',
  minOrderPaiseToRedeem: 'min_order_paise_to_redeem',
  coinsStackWithCoupons: 'coins_stack_with_coupons',
  vouchersEnabled: 'vouchers_enabled',
  maxVouchersPerDay: 'max_vouchers_per_day',
  referralEnabled: 'referral_enabled',
  referrerBonus: 'referrer_bonus',
  refereeBonus: 'referee_bonus',
  referralMinOrderPaise: 'referral_min_order_paise',
  maxReferralsPerCustomer: 'max_referrals_per_customer',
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

// ── Rules per city (migration 0063) ─────────────────────────────────────────
// A city is the shop's city, trimmed and lower-cased (as coin campaigns use it).
// A null value keeps the platform setting.

export const cityKey = (city) => {
  const key = typeof city === 'string' ? city.trim().toLowerCase() : '';
  return key || null;
};

const CITY_COLUMN = {
  earningEnabled: 'earning_enabled',
  earnCoinsPer100: 'earn_coins_per_100',
  minOrderPaiseToEarn: 'min_order_paise_to_earn',
  maxCoinsPerOrder: 'max_coins_per_order',
  redemptionEnabled: 'redemption_enabled',
  maxRedeemPercent: 'max_redeem_percent',
  minOrderPaiseToRedeem: 'min_order_paise_to_redeem',
  maxRedeemCoinsPerOrder: 'max_redeem_coins_per_order',
  maxRedeemPaisePerOrder: 'max_redeem_paise_per_order',
};
export const CITY_RULE_FIELDS = Object.keys(CITY_COLUMN);

const toCityRule = (row) => ({
  city: row.city,
  ...Object.fromEntries(Object.entries(CITY_COLUMN).map(([key, column]) => [key, row[column] ?? null])),
  updatedAt: row.updated_at,
});

async function cityRuleRow(city) {
  const key = cityKey(city);
  if (!key) return null;
  const { data, error } = await supabaseAdmin.from('reward_city_rules').select('*').eq('city', key).maybeSingle();
  // Before migration 0063 is applied there are no city rules: the platform's apply.
  if (error && MISSING_TABLE.has(error.code)) {
    logger.warn('reward_city_rules is missing: apply migration 0063');
    return null;
  }
  fail(error, 'Could not load the coin rules for this city.');
  return data ?? null;
}

/** The platform settings with a city's overrides laid over them. */
export function withCityRule(settings, rule) {
  if (!rule) return { ...settings, city: null };
  const merged = { ...settings, city: rule.city };
  for (const key of CITY_RULE_FIELDS) {
    if (key === 'earningEnabled') continue;
    if (rule[key] !== null && rule[key] !== undefined) merged[key] = rule[key];
  }
  merged.earningEnabled = rule.earningEnabled ?? true;
  // A city can stop spending but never start it: the platform switch stays an emergency stop.
  merged.redemptionEnabled = Boolean(settings.redemptionEnabled) && (rule.redemptionEnabled ?? true);
  return merged;
}

/** The coin rules that apply to a shop in `city`. */
export async function settingsForCity(city) {
  const [settings, row] = await Promise.all([getSettings(), cityRuleRow(city)]);
  return withCityRule(settings, row ? toCityRule(row) : null);
}

/** `GET /admin/rewards/city-rules` — every city's overrides, and the cities shops are in. */
export async function listCityRules() {
  const [{ data: rules, error }, { data: stores, error: storeError }] = await Promise.all([
    supabaseAdmin.from('reward_city_rules').select('*').order('city'),
    supabaseAdmin.from('stores').select('city').not('city', 'is', null).limit(20000),
  ]);
  fail(error, 'Could not load the coin rules by city.');
  fail(storeError, 'Could not load the shops’ cities.');
  const counts = new Map();
  for (const s of stores ?? []) {
    const key = cityKey(s.city);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    rules: (rules ?? []).map((row) => ({ ...toCityRule(row), shops: counts.get(row.city) ?? 0 })),
    cities: [...counts.entries()].map(([city, shops]) => ({ city, shops })).sort((a, b) => b.shops - a.shops || a.city.localeCompare(b.city)),
  };
}

/** `PUT /admin/rewards/city-rules/:city` — set (or clear, with null) a city's overrides. */
export async function saveCityRule(admin, city, input) {
  const key = cityKey(city);
  if (!key) throw unprocessable('INVALID_CITY', 'Name the city.');
  const before = await cityRuleRow(key);
  const patch = { city: key, updated_by: admin.id };
  for (const [field, column] of Object.entries(CITY_COLUMN)) if (input[field] !== undefined) patch[column] = input[field];
  const { data, error } = await supabaseAdmin.from('reward_city_rules').upsert(patch, { onConflict: 'city' }).select('*').single();
  if (error?.code === '23514') throw unprocessable('INVALID_REWARD_SETTINGS', 'One of these values is out of range.');
  fail(error, 'Could not save the coin rules for this city.');
  const was = before ? toCityRule(before) : null;
  const now = toCityRule(data);
  const changed = CITY_RULE_FIELDS.filter((f) => (was?.[f] ?? null) !== now[f]);
  if (changed.length) {
    await recordAdminAction(admin, {
      action: 'reward_settings_changed',
      targetType: 'settings',
      targetLabel: `Coin rules for ${key}`,
      details: { city: key, ...Object.fromEntries(changed.map((f) => [f, { from: was?.[f] ?? null, to: now[f] }])) },
    });
  }
  return { rule: now };
}

/** `DELETE /admin/rewards/city-rules/:city` — the city goes back to the platform rules. */
export async function deleteCityRule(admin, city) {
  const key = cityKey(city);
  const before = key ? await cityRuleRow(key) : null;
  if (!before) throw notFound('City rules');
  const { error } = await supabaseAdmin.from('reward_city_rules').delete().eq('id', before.id);
  fail(error, 'Could not remove the coin rules for this city.');
  await recordAdminAction(admin, {
    action: 'reward_settings_changed',
    targetType: 'settings',
    targetLabel: `Coin rules for ${key}`,
    details: { city: key, removed: toCityRule(before) },
  });
  return { removed: true };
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
      redemptionEnabled: settings.redemptionEnabled,
      vouchersEnabled: settings.vouchersEnabled,
    },
  };
}

// ── Spending at checkout (migration 0052) ───────────────────────────────────

async function participation(storeId) {
  const { data, error } = await supabaseAdmin.from('store_reward_participation').select('*').eq('store_id', storeId).maybeSingle();
  fail(error, 'Could not load the shop’s rewards settings.');
  return { acceptsCoins: data?.accepts_coins ?? true, merchantFundedPercent: data?.merchant_funded_percent ?? 0 };
}

/**
 * Whether, and how many, coins this customer may use on this shop's basket,
 * and what that takes off. `itemValuePaise` is the items after any coupon and
 * shop points. Returns the public `coins` block of the quote plus blockers
 * for a request that cannot be honoured. Never throws for a customer reason.
 *
 * `alreadyUsedCoins` is what other shops in the same checkout are using, so a
 * multi-shop checkout can never promise more than the wallet holds.
 */
export async function coinsForCheckout(customerId, store, options) {
  // Coins are an extra: if anything about them fails, checkout carries on
  // without them rather than failing the order.
  try {
    return await coinsForCheckoutUnsafe(customerId, store, options);
  } catch (error) {
    logger.warn('could not work out coins for checkout', { storeId: store.id, reason: error?.message ?? String(error) });
    const blockers = options?.requestedCoins > 0 ? [{ code: 'COINS_UNAVAILABLE', message: 'CPSE coins cannot be used right now. Try again, or check out without them.' }] : [];
    return { coins: { coinValuePaise: 0, availableCoins: 0, maxRedeemableCoins: 0, coinsUsed: 0, discountPaise: 0, canUse: false, reason: 'unavailable', excludedItemIds: [], eligibleValuePaise: 0 }, blockers };
  }
}

/**
 * The cart lines whose product, or the product's category, the shop marked
 * "no CPSE coins" (migration 0058). Returns their line ids.
 */
const MISSING_COLUMN = new Set(['42703', 'PGRST204']);
const MISSING_TABLE = new Set(['42P01', 'PGRST205']);

async function coinExcludedLineIds(storeId, lines) {
  const productIds = [...new Set(lines.map((line) => line.productId).filter(Boolean))];
  if (productIds.length === 0) return [];
  const { data: products, error } = await supabaseAdmin
    .from('products').select('id, category_id, coins_excluded').eq('store_id', storeId).in('id', productIds);
  // Before migration 0058 the column does not exist: then nothing is excluded.
  if (error && MISSING_COLUMN.has(error.code)) {
    logger.warn('coins_excluded is missing; apply migration 0058 so shops can keep items out of coin payments');
    return [];
  }
  if (error) throw new Error(`could not load products for coin limits: ${error.message}`);
  const categoryIds = [...new Set((products ?? []).map((p) => p.category_id).filter(Boolean))];
  let excludedCategories = new Set();
  if (categoryIds.length) {
    const { data: categories, error: categoryError } = await supabaseAdmin
      .from('categories').select('id').eq('store_id', storeId).eq('coins_excluded', true).in('id', categoryIds);
    if (categoryError) throw new Error(`could not load categories for coin limits: ${categoryError.message}`);
    excludedCategories = new Set((categories ?? []).map((c) => c.id));
  }
  const excludedProducts = new Set(
    (products ?? []).filter((p) => p.coins_excluded === true || (p.category_id && excludedCategories.has(p.category_id))).map((p) => p.id),
  );
  return lines.filter((line) => excludedProducts.has(line.productId)).map((line) => line.id);
}

/**
 * `lines` are the purchasable lines, each with `valuePaise`: its subtotal
 * after its share of any coupon and shop points. Coins cap on the lines that
 * may take coins; `itemValuePaise` (all lines) is what the minimum order uses.
 */
async function coinsForCheckoutUnsafe(customerId, store, { requestedCoins = 0, paymentMethod = null, itemValuePaise, lines, couponApplied = false, couponBlocksCoins = false, alreadyUsedCoins = 0 }) {
  // Without the lines nothing can be capped correctly: fail loudly (the caller's catch refuses coins).
  if (!Array.isArray(lines)) throw new Error('coinsForCheckout needs the cart lines');
  // The shop's city may have its own spending limits (migration 0063).
  let city = store.city;
  if (city === undefined) {
    const { data, error } = await supabaseAdmin.from('stores').select('city').eq('id', store.id).maybeSingle();
    fail(error, 'Could not load the shop’s city.');
    city = data?.city ?? null;
  }
  const settings = await settingsForCity(city);
  const blockers = [];
  const base = {
    coinValuePaise: settings.coinValuePaise, availableCoins: 0, maxRedeemableCoins: 0, coinsUsed: 0, discountPaise: 0, canUse: false, reason: null,
    excludedItemIds: [], eligibleValuePaise: 0,
  };

  const off = (reason, message) => {
    if (requestedCoins > 0) blockers.push({ code: 'COINS_UNAVAILABLE', message });
    return { coins: { ...base, reason }, blockers };
  };

  if (!settings.redemptionEnabled) return off('programme_off', 'CPSE coins cannot be used right now.');
  const row = await walletRow(customerId);
  const available = Math.max((row?.available ?? 0) - alreadyUsedCoins, 0);
  base.availableCoins = available;
  if (row?.redemption_suspended_at) return off('suspended', 'Using coins is paused on your account. Contact CPSE support.');
  const shop = await participation(store.id);
  if (!shop.acceptsCoins) return off('shop_not_participating', `${store.name} does not accept CPSE coins.`);
  if (store.shop_category && settings.excludedShopCategories.includes(store.shop_category)) {
    return off('shop_type_excluded', `CPSE coins cannot be used at this kind of shop.`);
  }
  // CPSE pays the shop back for coins through its payout, which cash and khata
  // orders do not have. Null: not chosen yet.
  if (paymentMethod && paymentMethod !== 'online') return off('online_only', 'CPSE coins can be used only when you pay online.');
  if (couponApplied && (!settings.coinsStackWithCoupons || couponBlocksCoins)) return off('not_with_coupons', 'CPSE coins cannot be combined with a coupon. Remove one of them.');
  if (itemValuePaise < settings.minOrderPaiseToRedeem) {
    return off('below_min_order', `CPSE coins can be used on orders of ₹${(settings.minOrderPaiseToRedeem / 100).toLocaleString('en-IN')} or more.`);
  }

  // Items the shop keeps out of coin payments (migration 0058).
  const excludedItemIds = await coinExcludedLineIds(store.id, lines);
  const excluded = new Set(excludedItemIds);
  const eligibleValuePaise = lines.reduce((sum, line) => sum + (excluded.has(line.id) ? 0 : Math.max(line.valuePaise, 0)), 0);
  base.excludedItemIds = excludedItemIds;
  base.eligibleValuePaise = eligibleValuePaise;
  if (lines.length > 0 && eligibleValuePaise <= 0) {
    return off('items_excluded', 'None of the items in this order can be paid for with CPSE coins.');
  }

  // The tightest of: what the wallet holds, the share of the items that may
  // take coins, the per-order coin limit and the per-order rupee limit.
  const byPercent = Math.floor(Math.floor((eligibleValuePaise * settings.maxRedeemPercent) / 100) / settings.coinValuePaise);
  const byRupees = settings.maxRedeemPaisePerOrder == null ? Infinity : Math.floor(settings.maxRedeemPaisePerOrder / settings.coinValuePaise);
  const byCoins = settings.maxRedeemCoinsPerOrder ?? Infinity;
  const max = Math.max(0, Math.min(available, byPercent, byRupees, byCoins));
  base.maxRedeemableCoins = max;
  base.canUse = max >= Math.max(settings.minRedeemCoins, 1);
  if (!base.canUse) base.reason = available <= 0 ? 'no_coins' : 'below_min_redeem';

  if (requestedCoins > 0) {
    if (requestedCoins > available) {
      blockers.push({ code: 'INSUFFICIENT_COINS', message: `You have ${available} coins to use.` });
    } else if (requestedCoins < settings.minRedeemCoins) {
      blockers.push({ code: 'BELOW_MIN_REDEEM_COINS', message: `Use at least ${settings.minRedeemCoins} coins at a time.` });
    } else if (requestedCoins > max) {
      blockers.push({ code: 'ABOVE_MAX_REDEEM_COINS', message: `You can use up to ${max} coins on this order.`, maxRedeemableCoins: max });
    } else {
      base.coinsUsed = requestedCoins;
      base.discountPaise = requestedCoins * settings.coinValuePaise;
    }
  }
  return { coins: base, blockers };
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

/**
 * Coins that came back because the shop could not pack a line (migration
 * 0062). Extra information only: null when nothing came back, or before the
 * migration is applied.
 */
export async function coinsReturnedFor(orderId) {
  try {
    const { data, error } = await supabaseAdmin
      .from('orders').select('coins_returned, coin_discount_returned_paise').eq('id', orderId).maybeSingle();
    if (error) throw error;
    return data?.coins_returned > 0 || data?.coin_discount_returned_paise > 0
      ? { coins: data.coins_returned, discountPaise: data.coin_discount_returned_paise }
      : null;
  } catch (error) {
    logger.warn('could not load returned coins for an order', { orderId, reason: error?.message ?? String(error) });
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

// ── The shop's side (migration 0052) ────────────────────────────────────────

/** `GET /merchant/stores/:storeId/rewards` — does this shop accept coins, and what came in through them. */
export async function storeRewards(store, { page = 1, limit = 20 } = {}) {
  const [shop, settings] = await Promise.all([participation(store.id), getSettings()]);
  const from = (page - 1) * limit;
  const { data, error, count } = await supabaseAdmin
    .from('reward_funding_records')
    .select('order_id, coins, discount_paise, platform_paise, merchant_paise, status, created_at', { count: 'exact' })
    .eq('store_id', store.id)
    .order('created_at', { ascending: false })
    .range(from, from + limit - 1);
  fail(error, 'Could not load coin redemptions.');
  const ids = (data ?? []).map((r) => r.order_id);
  const { data: orders } = ids.length ? await supabaseAdmin.from('orders').select('id, order_number').in('id', ids) : { data: [] };
  const number = new Map((orders ?? []).map((o) => [o.id, o.order_number]));
  return {
    participation: { ...shop, programmeOn: settings.redemptionEnabled },
    redemptions: (data ?? []).map((r) => ({
      order: { id: r.order_id, orderNumber: number.get(r.order_id) ?? null },
      coins: r.coins,
      discountPaise: r.discount_paise,
      paidByPlatformPaise: r.platform_paise,
      paidByShopPaise: r.merchant_paise,
      status: r.status,
      at: r.created_at,
    })),
    total: count ?? 0,
  };
}

/** `PUT /merchant/stores/:storeId/rewards` — opt in or out of accepting coins. */
export async function setStoreParticipation(store, { acceptsCoins }) {
  const { error } = await supabaseAdmin
    .from('store_reward_participation')
    .upsert({ store_id: store.id, accepts_coins: acceptsCoins }, { onConflict: 'store_id' });
  fail(error, 'Could not save.');
  return storeRewards(store);
}
