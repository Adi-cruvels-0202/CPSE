import { supabaseAdmin } from '../../lib/supabase.js';
import { internal } from '../../lib/errors.js';
import { paiseToRupees, toCsv } from '../../lib/csv.js';
import { checkRange } from '../delivery/deliveryReports.service.js';
import * as deliveryReports from '../delivery/deliveryReports.service.js';

/**
 * Admin → Finance (spec §4.3): where the money went in a date range, from the
 * ledgers and records that already exist. Read-only: it books, settles and
 * changes nothing, and it is not a settlement statement (what shops owe for
 * their own campaigns is collected in shopCampaigns.service.js, 0064).
 *
 * Counted by India dates (at most 92 days):
 *   coin discounts     reward_funding_records by when the order was placed,
 *                      at current amounts (coins given back for unpacked
 *                      items are off); called-off orders are left out. A past
 *                      range can change when one of its orders is cancelled.
 *   CPSE coupons       platform coupon uses still applied. Free delivery from
 *                      one is the shop's loss only when no CPSE delivery
 *                      carried the order; on a CPSE delivery it is a fee CPSE
 *                      gave up, already in the delivery figures.
 *   campaign coins     reward_campaign_grants, less coins taken back since.
 *                      CPSE's are coins issued (a liability until spent, so
 *                      not in "CPSE paid for"); a shop's are charged to the
 *                      shop when granted.
 *   vouchers           face value vs the coins' value (what the provider
 *                      charges CPSE is not stored yet)
 *   rider pay          earned in the range vs payouts recorded in it; "unpaid
 *                      now" is what each rider is owed today, a rider whose
 *                      corrections leave them below zero shown on their own
 *   delivery           the delivery report's money totals (same rules)
 *   payments           charges marked paid in the range — online (through
 *                      the payment provider, a combined checkout once), cash
 *                      taken at the counter or door, and khata credit — and
 *                      refunds completed or failed in it; open refunds are
 *                      the ones open now
 */

const PAGE = 1000;
const MAX_ROWS = 20_000;
const CHUNK = 100;
const OFFLINE = new Set(['cash', 'khata']);

const fail = (error, message) => {
  if (error) throw internal(message);
};
const sum = (rows, key) => rows.reduce((t, r) => t + (r[key] ?? 0), 0);
const chunks = (list) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));
const tally = (list) => ({ count: list.length, amountPaise: sum(list, 'amount_paise') });

/** Every row, paged until an empty page whatever the API's row cap is; past the limit the result is marked cut short. */
async function loadAll(build, what) {
  const rows = [];
  for (let offset = 0; offset <= MAX_ROWS; ) {
    const { data, error } = await build().range(offset, offset + PAGE - 1);
    fail(error, `Could not load ${what}.`);
    if (!data?.length) break;
    rows.push(...data);
    offset += data.length;
  }
  return rows.length > MAX_ROWS ? { rows: rows.slice(0, MAX_ROWS), truncated: true } : { rows, truncated: false };
}

/** Rows whose `key` is in `ids`, a chunk at a time (each chunk paged). */
async function inChunks(build, key, ids, what) {
  const rows = [];
  let truncated = false;
  for (const part of chunks([...new Set(ids)].filter(Boolean))) {
    const page = await loadAll(() => build().in(key, part), what);
    rows.push(...page.rows);
    truncated ||= page.truncated;
  }
  return { rows, truncated };
}

const inRange = (table, columns, column, { start, end }) => () =>
  supabaseAdmin.from(table).select(columns).gte(column, start).lt(column, end).order(column).order('id');

async function coinDiscounts(range) {
  const { rows, truncated } = await loadAll(
    inRange('reward_funding_records', 'id, store_id, coins, discount_paise, platform_paise, merchant_paise, status', 'created_at', range),
    'coin discounts',
  );
  // Called off, or every coin given back for items not packed: nothing left to fund.
  const live = rows.filter((r) => r.status !== 'reversed' && r.discount_paise > 0);
  return {
    rows: live,
    truncated,
    summary: {
      orders: live.length,
      coins: sum(live, 'coins'),
      discountPaise: sum(live, 'discount_paise'),
      cpsePaise: sum(live, 'platform_paise'),
      shopPaise: sum(live, 'merchant_paise'),
      reversedOrders: rows.filter((r) => r.status === 'reversed').length,
    },
  };
}

async function cpseCoupons(range) {
  const coupons = await loadAll(() => supabaseAdmin.from('coupons').select('id').eq('source', 'platform').order('id'), 'CPSE coupons');
  const uses = await inChunks(
    inRange('coupon_redemptions', 'id, order_id, store_id, discount_paise, waived_delivery_paise, status', 'created_at', range),
    'coupon_id', coupons.rows.map((c) => c.id), 'CPSE coupon uses',
  );
  const applied = uses.rows.filter((r) => r.status === 'applied');
  // Orders a CPSE delivery carried: free delivery on them is a fee CPSE gave up, not the shop.
  const waived = applied.filter((r) => r.waived_delivery_paise > 0);
  const carried = await inChunks(
    () => supabaseAdmin.from('delivery_requests').select('id, order_id').eq('status', 'delivered').order('id'),
    'order_id', waived.map((r) => r.order_id), 'deliveries',
  );
  const byCpse = new Set(carried.rows.map((d) => d.order_id));
  const rows = applied.map((r) => ({
    ...r,
    shopDeliveryPaise: byCpse.has(r.order_id) ? 0 : r.waived_delivery_paise,
    cpseDeliveryPaise: byCpse.has(r.order_id) ? r.waived_delivery_paise : 0,
  }));
  return {
    rows,
    truncated: coupons.truncated || uses.truncated || carried.truncated,
    summary: {
      uses: rows.length,
      discountPaise: sum(rows, 'discount_paise'),
      shopDeliveryWaivedPaise: sum(rows, 'shopDeliveryPaise'),
      cpseDeliveryWaivedPaise: sum(rows, 'cpseDeliveryPaise'),
    },
  };
}

async function campaignCoins(range) {
  const grants = await loadAll(
    inRange('reward_campaign_grants', 'id, ledger_entry_id, funded_by_store_id, coins, coin_value_paise', 'created_at', range),
    'campaign coins',
  );
  // Coins taken back since (refunds), the way reward_campaign_stats counts them.
  const reversals = await inChunks(
    () => supabaseAdmin.from('reward_ledger').select('id, reference_entry_id, coins').eq('kind', 'reversal').order('id'),
    'reference_entry_id', grants.rows.map((g) => g.ledger_entry_id), 'coins taken back',
  );
  const back = new Map();
  for (const r of reversals.rows) back.set(r.reference_entry_id, (back.get(r.reference_entry_id) ?? 0) + Math.abs(r.coins));
  const rows = grants.rows.map((g) => {
    const takenBack = Math.min(back.get(g.ledger_entry_id) ?? 0, g.coins);
    return { ...g, takenBack, netValuePaise: (g.coins - takenBack) * g.coin_value_paise };
  });
  const summarise = (list) => ({
    grants: list.length,
    coins: sum(list, 'coins'),
    coinsTakenBack: sum(list, 'takenBack'),
    valuePaise: sum(list, 'netValuePaise'),
  });
  const byShop = rows.filter((r) => r.funded_by_store_id);
  return {
    rows: byShop,
    truncated: grants.truncated || reversals.truncated,
    summary: { cpse: summarise(rows.filter((r) => !r.funded_by_store_id)), shops: summarise(byShop) },
  };
}

async function vouchers(range) {
  const { rows, truncated } = await loadAll(
    inRange('voucher_orders', 'id, status, denomination_paise, coins, coin_value_paise', 'created_at', range),
    'vouchers',
  );
  const summarise = (list) => ({
    count: list.length,
    faceValuePaise: sum(list, 'denomination_paise'),
    coinValuePaise: list.reduce((t, r) => t + r.coins * r.coin_value_paise, 0),
  });
  return {
    truncated,
    summary: {
      issued: summarise(rows.filter((r) => r.status === 'issued')),
      issuing: summarise(rows.filter((r) => r.status === 'issuing')),
      failed: summarise(rows.filter((r) => r.status === 'failed')),
      providerCostKnown: false,
    },
  };
}

async function riderPay(range) {
  const [earned, paid, unpaid] = await Promise.all([
    loadAll(inRange('rider_earnings', 'id, kind, amount_paise', 'created_at', range), 'rider pay'),
    loadAll(inRange('rider_payouts', 'id, amount_paise', 'created_at', range), 'rider payouts'),
    loadAll(() => supabaseAdmin.from('rider_earnings').select('id, rider_id, amount_paise').is('payout_id', null).order('id'), 'unpaid rider pay'),
  ]);
  const byKind = {};
  for (const e of earned.rows) byKind[e.kind] = (byKind[e.kind] ?? 0) + e.amount_paise;
  const balance = new Map();
  for (const e of unpaid.rows) balance.set(e.rider_id, (balance.get(e.rider_id) ?? 0) + e.amount_paise);
  // One rider's negative correction never lowers what another is owed.
  const owed = [...balance.values()].filter((v) => v > 0);
  const inDebt = [...balance.values()].filter((v) => v < 0);
  return {
    truncated: earned.truncated || paid.truncated || unpaid.truncated,
    summary: {
      earnedPaise: sum(earned.rows, 'amount_paise'),
      byKind,
      paidOutPaise: sum(paid.rows, 'amount_paise'),
      payouts: paid.rows.length,
      unpaidNowPaise: owed.reduce((t, v) => t + v, 0),
      ridersOwed: owed.length,
      ridersBelowZero: { count: inDebt.length, amountPaise: -inDebt.reduce((t, v) => t + v, 0) },
    },
  };
}

async function payments(range) {
  const [charges, refunded, failed, open] = await Promise.all([
    loadAll(
      () => inRange('payments', 'id, provider, amount_paise, status', 'paid_at', range)().is('parent_payment_id', null).in('status', ['paid', 'refunded']),
      'payments',
    ),
    loadAll(() => inRange('refunds', 'id, method, amount_paise', 'refunded_at', range)().eq('status', 'refunded'), 'refunds'),
    loadAll(() => inRange('refunds', 'id, payment_id, amount_paise', 'failed_at', range)().eq('status', 'failed'), 'failed refunds'),
    loadAll(() => supabaseAdmin.from('refunds').select('id, amount_paise').in('status', ['initiated', 'processing']).order('id'), 'open refunds'),
  ]);
  // A failed refund that was tried again (and is live or done) is not money still owed.
  const retried = await inChunks(
    () => supabaseAdmin.from('refunds').select('id, payment_id').neq('status', 'failed').order('id'),
    'payment_id', failed.rows.map((r) => r.payment_id), 'refund retries',
  );
  const retriedPayments = new Set(retried.rows.map((r) => r.payment_id));

  const online = charges.rows.filter((c) => !OFFLINE.has(c.provider));
  const byProvider = {};
  for (const c of online) {
    byProvider[c.provider] ??= { count: 0, amountPaise: 0 };
    byProvider[c.provider].count += 1;
    byProvider[c.provider].amountPaise += c.amount_paise;
  }
  const byMethod = {};
  for (const r of refunded.rows) byMethod[r.method] = (byMethod[r.method] ?? 0) + r.amount_paise;
  return {
    truncated: [charges, refunded, failed, open, retried].some((p) => p.truncated),
    summary: {
      online: { ...tally(online), byProvider },
      cash: tally(charges.rows.filter((c) => c.provider === 'cash')),
      khata: tally(charges.rows.filter((c) => c.provider === 'khata')),
      refunded: { ...tally(refunded.rows), byMethod },
      refundsFailed: tally(failed.rows.filter((r) => !retriedPayments.has(r.payment_id))),
      refundsOpenNow: tally(open.rows),
    },
  };
}

// Money figures from the delivery report. The route's role (reconciliation.view) is only
// given to roles that also hold delivery.reports (adminPermissions.js); keep it that way.
async function delivery(from, to) {
  const { report } = await deliveryReports.report({ from, to }, { money: true });
  const t = report.totals;
  return {
    truncated: report.truncated,
    summary: {
      customerFeePaise: t.customerFeePaise,
      partnerCostPaise: t.partnerCostPaise,
      partnerCostAtRiskPaise: t.partnerCostAtRiskPaise,
      riderPayPaise: t.riderPayPaise,
      riderAdjustmentsPaise: t.riderAdjustmentsPaise ?? 0,
      // What fees left after partners and riders were paid (negative = CPSE paid more than it charged).
      marginPaise: t.customerFeePaise - t.partnerCostPaise - t.riderPayPaise,
    },
  };
}

/**
 * Discount funding per shop — not a full settlement (online takings, cash and
 * khata are not in it). CPSE's side: its share of coin discounts and CPSE
 * coupons used there (with free delivery when the shop delivered); the shop's
 * side: coins its own campaigns gave, less coins taken back. net > 0: CPSE
 * funded more at the shop than the shop's campaigns cost CPSE.
 */
async function byShop(coins, coupons, campaigns) {
  const shops = new Map();
  const row = (id) => {
    if (!shops.has(id)) shops.set(id, { storeId: id, orders: 0, coinDiscountPaise: 0, cpseCoinPaise: 0, shopCoinPaise: 0, cpseCouponPaise: 0, shopCampaignPaise: 0 });
    return shops.get(id);
  };
  for (const r of coins) {
    const s = row(r.store_id);
    s.orders += 1;
    s.coinDiscountPaise += r.discount_paise;
    s.cpseCoinPaise += r.platform_paise;
    s.shopCoinPaise += r.merchant_paise;
  }
  for (const r of coupons) {
    const paise = r.discount_paise + r.shopDeliveryPaise;
    if (paise > 0) row(r.store_id).cpseCouponPaise += paise;
  }
  for (const r of campaigns) if (r.netValuePaise > 0) row(r.funded_by_store_id).shopCampaignPaise += r.netValuePaise;

  const { rows: stores } = await inChunks(() => supabaseAdmin.from('stores').select('id, name').order('id'), 'id', [...shops.keys()], 'shops');
  const names = new Map(stores.map((s) => [s.id, s.name]));
  return [...shops.values()]
    .map((s) => ({ ...s, storeName: names.get(s.storeId) ?? 'Shop', netDiscountFundingPaise: s.cpseCoinPaise + s.cpseCouponPaise - s.shopCampaignPaise }))
    .sort((a, b) => Math.abs(b.netDiscountFundingPaise) - Math.abs(a.netDiscountFundingPaise) || a.storeName.localeCompare(b.storeName));
}

export async function reconciliation({ from, to }) {
  const range = checkRange(from, to);
  const [coins, coupons, campaigns, voucherFigures, riders, delivered, paid] = await Promise.all([
    coinDiscounts(range), cpseCoupons(range), campaignCoins(range), vouchers(range), riderPay(range), delivery(from, to), payments(range),
  ]);
  const shops = await byShop(coins.rows, coupons.rows, campaigns.rows);
  return {
    finance: {
      range: { from, to },
      truncated: [coins, coupons, campaigns, voucherFigures, riders, delivered, paid].some((p) => p.truncated),
      discounts: {
        coins: coins.summary,
        cpseCoupons: coupons.summary,
        campaignCoins: campaigns.summary,
        // Discounts CPSE paid for at shops (CPSE campaign coins are a liability until spent, so not here).
        cpseFundedPaise: coins.summary.cpsePaise + coupons.summary.discountPaise + coupons.summary.shopDeliveryWaivedPaise,
        shopFundedPaise: coins.summary.shopPaise + campaigns.summary.shops.valuePaise,
      },
      shops,
      vouchers: voucherFigures.summary,
      riders: riders.summary,
      delivery: delivered.summary,
      payments: paid.summary,
    },
  };
}

const SHOP_COLUMNS = [
  ['shop', 'storeName'],
  ['orders_with_coins', 'orders'],
  ['coin_discount_rupees', 'coinDiscountPaise'],
  ['cpse_coin_share_rupees', 'cpseCoinPaise'],
  ['shop_coin_share_rupees', 'shopCoinPaise'],
  ['cpse_coupon_rupees', 'cpseCouponPaise'],
  ['shop_campaign_coins_rupees', 'shopCampaignPaise'],
  ['net_discount_funding_rupees', 'netDiscountFundingPaise'],
];

/** Discount funding by shop as CSV (shop names and amounts only). */
export async function shopsCsv({ from, to }) {
  const { finance } = await reconciliation({ from, to });
  const headers = SHOP_COLUMNS.map(([h]) => h);
  const rows = finance.shops.map((s) =>
    Object.fromEntries(SHOP_COLUMNS.map(([h, key]) => [h, key.endsWith('Paise') ? paiseToRupees(s[key]) : s[key]])));
  return { csv: toCsv(headers, rows), count: rows.length, truncated: finance.truncated };
}
