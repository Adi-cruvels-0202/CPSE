import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { paiseToRupees, toCsv } from '../../lib/csv.js';
import { recordAdminAction } from '../admin/adminLog.js';

/**
 * What shops owe CPSE for their own coin campaigns (migration 0064), and
 * recording what CPSE has collected or written off.
 *
 *   charged    value of the coins the shop's campaigns gave (at the coin value then)
 *   refunded   value of those coins refunds took back
 *   collected / waived / credit paid back / corrections: recorded here
 *              (shop_campaign_settlements, append-only)
 *   owed       folded in time order; below zero is a credit. A refund never turns
 *              a write-off into a credit: only money collected can become one.
 *
 * Everything is worked out in the database from the append-only records; the
 * only writer is record_shop_campaign_settlement(), which locks the shop and
 * refuses more than is owed. Money is recorded, not moved.
 */

const MISSING = new Set(['42883', 'PGRST202', '42P01', 'PGRST205']);
const notReady = () =>
  new AppError(409, 'NOT_READY', 'Collecting from shops needs database update 0064. Ask the project owner to apply it.');

const toBalance = (r, name) => ({
  storeId: r.store_id,
  storeName: name ?? 'Shop',
  chargedPaise: Number(r.charged_paise),
  refundedPaise: Number(r.refunded_paise),
  collectedPaise: Number(r.collected_paise),
  waivedPaise: Number(r.waived_paise),
  creditPaidPaise: Number(r.credit_paid_paise ?? 0),
  correctedCollectedPaise: Number(r.corrected_collected_paise ?? 0),
  correctedWaivedPaise: Number(r.corrected_waived_paise ?? 0),
  correctedCreditPaidPaise: Number(r.corrected_credit_paid_paise ?? 0),
  waiverReleasedPaise: Number(r.waiver_released_paise ?? 0),
  waivedOpenPaise: Number(r.waived_open_paise ?? 0),
  owedPaise: Number(r.owed_paise),
  grants: Number(r.grants),
  lastGrantAt: r.last_grant_at ?? null,
  lastSettlementAt: r.last_settlement_at ?? null,
});

const PAGE = 1000;

/** Every shop's balance, paged past the API's row cap. */
async function balances(storeId = null) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabaseAdmin
      .rpc('shop_campaign_balances', { p_store_id: storeId })
      .order('store_id')
      .range(offset, offset + PAGE - 1);
    if (error && MISSING.has(error.code)) return null;
    if (error) throw internal('Could not work out what shops owe.');
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) return rows;
  }
}

async function storeNames(ids) {
  const names = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabaseAdmin.from('stores').select('id, name').in('id', ids.slice(i, i + 200));
    if (error) throw internal('Could not load the shops.');
    for (const s of data ?? []) names.set(s.id, s.name);
  }
  return names;
}

/** `GET /admin/finance/shop-campaigns`: every shop with a balance, most owed first. */
export async function list() {
  const rows = await balances();
  if (rows === null) return { ready: false, shops: [], totals: { owedPaise: 0, creditPaise: 0, collectedPaise: 0, waivedPaise: 0 } };
  const names = await storeNames(rows.map((r) => r.store_id));
  const shops = rows
    .map((r) => toBalance(r, names.get(r.store_id)))
    .sort((a, b) => b.owedPaise - a.owedPaise || a.storeName.localeCompare(b.storeName));
  return {
    ready: true,
    shops,
    totals: {
      owedPaise: shops.reduce((n, s) => n + Math.max(s.owedPaise, 0), 0),
      creditPaise: shops.reduce((n, s) => n + Math.max(-s.owedPaise, 0), 0),
      collectedPaise: shops.reduce((n, s) => n + s.collectedPaise, 0),
      waivedPaise: shops.reduce((n, s) => n + s.waivedPaise, 0),
    },
  };
}

/** `GET /admin/finance/shop-campaigns.csv`. */
export async function listCsv() {
  const { shops } = await list();
  // owed = charged − refunded − collected − waived + credit_paid + corrected_collected
  //        + corrected_waived − corrected_credit_paid + waiver_released
  const csv = toCsv(
    [
      'shop', 'charged_rupees', 'refunded_rupees', 'collected_rupees', 'waived_rupees', 'credit_paid_rupees',
      'corrected_collected_rupees', 'corrected_waived_rupees', 'corrected_credit_paid_rupees', 'waiver_released_rupees',
      'owed_rupees', 'grants', 'last_grant_at', 'last_settlement_at',
    ],
    shops.map((s) => ({
      shop: s.storeName,
      charged_rupees: paiseToRupees(s.chargedPaise),
      refunded_rupees: paiseToRupees(s.refundedPaise),
      collected_rupees: paiseToRupees(s.collectedPaise),
      waived_rupees: paiseToRupees(s.waivedPaise),
      credit_paid_rupees: paiseToRupees(s.creditPaidPaise),
      corrected_collected_rupees: paiseToRupees(s.correctedCollectedPaise),
      corrected_waived_rupees: paiseToRupees(s.correctedWaivedPaise),
      corrected_credit_paid_rupees: paiseToRupees(s.correctedCreditPaidPaise),
      waiver_released_rupees: paiseToRupees(s.waiverReleasedPaise),
      owed_rupees: paiseToRupees(s.owedPaise),
      grants: s.grants,
      last_grant_at: s.lastGrantAt ?? '',
      last_settlement_at: s.lastSettlementAt ?? '',
    })),
  );
  return { csv, count: shops.length };
}

/** `GET /admin/finance/shop-campaigns/:storeId`: the balance, each campaign, and every settlement. */
export async function statement(storeId) {
  const { data: store, error: storeError } = await supabaseAdmin.from('stores').select('id, name').eq('id', storeId).maybeSingle();
  if (storeError) throw internal('Could not load the shop.');
  if (!store) throw notFound('Store');
  const rows = await balances(storeId);
  if (rows === null) throw notReady();
  const balance = toBalance(
    rows[0] ?? { store_id: storeId, charged_paise: 0, refunded_paise: 0, collected_paise: 0, waived_paise: 0, owed_paise: 0, grants: 0 },
    store.name,
  );

  const [{ data: campaigns, error: cError }, { data: settlements, error: sError }] = await Promise.all([
    supabaseAdmin.from('reward_campaigns').select('id, name, starts_at, ends_at, is_active, approved_at')
      .eq('store_id', storeId).order('starts_at', { ascending: false }).limit(200),
    supabaseAdmin.from('shop_campaign_settlements')
      .select('id, kind, amount_paise, corrects_id, owed_before_paise, reference, note, recorded_by, created_at')
      .eq('store_id', storeId).order('created_at', { ascending: false }).limit(500),
  ]);
  if (cError) throw internal('Could not load the shop’s campaigns.');
  if (sError) throw internal('Could not load the collections.');

  const ids = (campaigns ?? []).map((c) => c.id);
  let stats = new Map();
  if (ids.length) {
    const { data, error } = await supabaseAdmin.rpc('reward_campaign_stats', { p_campaign_ids: ids });
    if (error) throw internal('Could not load campaign spending.');
    stats = new Map((data ?? []).map((r) => [r.campaign_id, r]));
  }
  const adminIds = [...new Set((settlements ?? []).map((s) => s.recorded_by).filter(Boolean))];
  let admins = new Map();
  if (adminIds.length) {
    const { data, error } = await supabaseAdmin.from('platform_admins').select('id, full_name, email').in('id', adminIds);
    if (error) throw internal('Could not load who recorded the collections.');
    admins = new Map((data ?? []).map((a) => [a.id, a.full_name || a.email]));
  }

  // What still stands of each write-off: the most a correction of it can give back.
  const open = rows[0]?.open_waivers ?? {};
  return {
    balance,
    campaigns: (campaigns ?? []).map((c) => {
      const s = stats.get(c.id);
      return {
        id: c.id,
        name: c.name,
        startsAt: c.starts_at,
        endsAt: c.ends_at,
        isActive: c.is_active,
        approved: Boolean(c.approved_at),
        coinsGiven: s ? s.coins_given : 0,
        coinsTakenBack: s ? s.coins_taken_back : 0,
        chargedPaise: s ? Number(s.value_paise) : 0,
        refundedPaise: s ? Number(s.value_taken_back_paise) : 0,
      };
    }),
    settlements: (settlements ?? []).map((s) => ({
      id: s.id,
      kind: s.kind,
      amountPaise: s.amount_paise,
      correctsId: s.corrects_id ?? null,
      openPaise: s.kind === 'waived' ? Number(open[s.id] ?? 0) : null,
      owedBeforePaise: Number(s.owed_before_paise),
      reference: s.reference ?? null,
      note: s.note ?? null,
      recordedBy: s.recorded_by ? (admins.get(s.recorded_by) ?? 'Admin') : null,
      at: s.created_at,
    })),
  };
}

const ACTIONS = {
  collected: 'shop_campaign_collected',
  waived: 'shop_campaign_waived',
  credit_paid: 'shop_campaign_credit_paid',
  correction: 'shop_campaign_corrected',
};

/**
 * `POST /admin/finance/shop-campaigns/:storeId/settlements`. Records money the
 * shop has paid (collected), an amount CPSE lets go (waived, with a reason),
 * money paid back to a shop in credit (credit_paid), or a correction of an
 * earlier row. The same idempotency key with the same details returns the
 * statement without writing; with other details it is refused.
 */
export async function settle(admin, storeId, { kind, amountPaise, reference, note, idempotencyKey, correctsId }) {
  const { data: store, error: storeError } = await supabaseAdmin.from('stores').select('id, name').eq('id', storeId).maybeSingle();
  if (storeError) throw internal('Could not load the shop.');
  if (!store) throw notFound('Store');

  const { data: result, error } = await supabaseAdmin.rpc('record_shop_campaign_settlement', {
    p_store_id: storeId, p_kind: kind, p_amount_paise: amountPaise, p_reference: reference ?? null,
    p_note: note ?? null, p_idempotency_key: idempotencyKey, p_recorded_by: admin.id, p_corrects_id: correctsId ?? null,
  });
  if (error && MISSING.has(error.code)) throw notReady();
  if (error) throw internal('Could not record it.');
  if (result === 'not_found') throw notFound('Store');
  if (result === 'duplicate_reference') throw conflict('This reference is already recorded for this shop.');
  if (result === 'nothing_owed') throw conflict('This shop owes nothing for its campaigns right now.');
  if (result === 'no_credit') throw conflict('This shop has no credit to pay back.');
  if (result === 'key_reused') {
    throw conflict('This request was already recorded with different details. Nothing new was recorded: open the statement again.');
  }
  if (result === 'nothing_open') {
    throw conflict('Refunds have already used up this write-off: nothing of it is left to correct.');
  }
  if (result === 'bad_correction') throw unprocessable('BAD_CORRECTION', 'Choose a collection, write-off or payback of this shop to correct.');
  if (result === 'too_much') {
    throw unprocessable(
      'ABOVE_OWED',
      kind === 'correction'
        ? 'That is more than is left of the entry being corrected. Nothing was recorded.'
        : 'That is more than the shop owes (or is owed) now. Nothing was recorded. Check the statement again.',
    );
  }

  // A replay (same key, same details) wrote nothing. Log a new row, and a
  // replayed one whose first attempt never got as far as the log.
  const isNew = !String(result).startsWith('replay:');
  const id = String(result).replace(/^replay:/, '');
  let logged = false;
  if (!isNew) {
    const { data: existing, error: logError } = await supabaseAdmin
      .from('admin_actions').select('id').eq('target_id', storeId).contains('details', { settlementId: id }).limit(1);
    logged = logError ? true : (existing ?? []).length > 0;
  }
  if (!logged) {
    await recordAdminAction(admin, {
      action: ACTIONS[kind], targetType: 'store', targetId: storeId, targetLabel: store.name,
      reason: kind === 'waived' || kind === 'correction' ? note : null,
      details: { settlementId: id, amountPaise, reference: reference ?? null, correctsId: correctsId ?? null, idempotencyKey },
    });
  }
  return { settlementId: id, ...(await statement(storeId)) };
}
