import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { env } from '../../config/env.js';
import { recordAdminAction } from '../admin/adminLog.js';
import { emitToStore } from '../notifications/merchantNotification.service.js';
import { payoutProvider, PayoutUnavailable } from './providers/index.js';
import { countOrders, isMissing, loadPayout, sendPayout } from './payoutRun.service.js';

/** What a shop and an admin see and may do about payouts (migration 0070). */

const notReady = () => new AppError(409, 'NOT_READY', 'Payouts need database update 0070. Ask the project owner to apply it.');
const check = (error, message) => {
  if (isMissing(error)) throw notReady();
  if (error) throw internal(message);
};

export const STATUS_LABELS = { queued: 'Starting', processing: 'On its way', paid: 'Paid', failed: 'Did not go through', reversed: 'Returned by the bank' };
const KIND_LABELS = {
  order_sale: 'Paid by the customer', platform_discount: 'Discount paid by CPSE', delivery_fee: 'Delivery fee', commission: 'CPSE commission', commission_tax: 'Tax on commission',
  adjustment: 'Correction', payout: 'Sent to you', payout_returned: 'Payout returned',
};

const toAccount = (row) =>
  row && {
    id: row.id, kind: row.kind, holderName: row.holder_name, masked: row.masked, ifsc: row.ifsc ?? null, status: row.status,
    rejectReason: row.reject_reason ?? null, addedAt: row.created_at, decidedAt: row.decided_at ?? null,
  };

/** `admin` adds what only CPSE should see. */
const toPayout = (row, { admin = false } = {}) => ({
  id: row.id, amountPaise: row.amount_paise, status: row.status, statusLabel: STATUS_LABELS[row.status],
  account: row.account ? { kind: row.account.kind, masked: row.account.masked } : null,
  bankReference: row.utr ?? null, failureReason: row.failure_reason ?? null, createdAt: row.created_at, paidAt: row.paid_at ?? null,
  ...(admin && {
    store: row.store ? { id: row.store_id, name: row.store.name } : null,
    source: row.source, attempts: row.attempts, partnerStatus: row.provider_status ?? null, partnerReference: row.provider_payout_ref ?? null, reviewNote: row.review_note ?? null,
  }),
});

const PAYOUT_COLUMNS =
  'id, store_id, account_id, amount_paise, status, provider_status, provider_payout_ref, utr, failure_reason, review_note, source, attempts, created_at, paid_at';

const live = () => payoutProvider().live();

async function settingsRow() {
  const { data, error } = await supabaseAdmin.from('merchant_payout_settings').select('*').eq('id', 1).maybeSingle();
  check(error, 'Could not load the payout settings.');
  return data;
}
const toSettings = (row) => ({
  isEnabled: row.is_enabled, startsAt: row.starts_at ?? null, commissionBps: row.commission_bps, commissionTaxBps: row.commission_tax_bps, holdDays: row.hold_days, minPayoutPaise: row.min_payout_paise,
});

async function termsRow(storeId) {
  const { data, error } = await supabaseAdmin.from('merchant_payout_terms').select('*').eq('store_id', storeId).maybeSingle();
  check(error, 'Could not load the payout terms.');
  return data ?? null;
}

async function figures(storeId, isLive) {
  const [balance, available, open, accounts] = await Promise.all([
    supabaseAdmin.from('merchant_payable_balances').select('balance_paise').eq('store_id', storeId).eq('live', isLive).maybeSingle(),
    supabaseAdmin.rpc('merchant_available_paise', { p_store_id: storeId, p_live: isLive }),
    supabaseAdmin.from('merchant_payouts').select('amount_paise').eq('store_id', storeId).eq('live', isLive).in('status', ['queued', 'processing']),
    supabaseAdmin.from('merchant_payout_accounts').select('*').eq('store_id', storeId).eq('live', isLive).order('created_at', { ascending: false }).limit(20),
  ]);
  for (const answer of [balance, available, open, accounts]) check(answer.error, 'Could not load the payout figures.');
  const owed = Number(balance.data?.balance_paise ?? 0);
  const rows = accounts.data ?? [];
  const newest = rows[0];
  return {
    balance: {
      owedPaise: owed, availablePaise: Number(available.data), heldPaise: owed - Number(available.data),
      onTheWayPaise: (open.data ?? []).reduce((sum, row) => sum + row.amount_paise, 0),
    },
    account: toAccount(rows.find((row) => row.status === 'approved')) ?? null,
    pendingAccount: toAccount(rows.find((row) => row.status === 'pending')) ?? null,
    // Only while it is the latest word: a newer account makes an old "no" history.
    rejectedAccount: newest?.status === 'rejected' ? toAccount(newest) : null,
    accounts: rows,
  };
}

// ── The shop ────────────────────────────────────────────────────────────────

export async function summary(store) {
  const isLive = live();
  let set;
  try {
    set = await settingsRow();
  } catch (error) {
    if (error.code === 'NOT_READY') return { ready: false };
    throw error;
  }
  const [{ accounts: _all, ...now }, terms] = await Promise.all([figures(store.id, isLive), termsRow(store.id)]);
  return {
    ready: true, testMode: !isLive, ...now,
    terms: {
      isEnabled: set.is_enabled, holdDays: set.hold_days, minPayoutPaise: set.min_payout_paise,
      commissionBps: terms?.commission_bps ?? set.commission_bps, commissionTaxBps: set.commission_tax_bps, isPaused: terms?.is_paused ?? false, pauseReason: terms?.is_paused ? terms.pause_reason : null,
    },
  };
}

async function payoutPage(storeId, { page, limit, status }, { admin = false } = {}) {
  const from = (page - 1) * limit;
  let query = supabaseAdmin.from('merchant_payouts').select(PAYOUT_COLUMNS, { count: 'exact' }).eq('live', live());
  if (storeId) query = query.eq('store_id', storeId);
  if (status) query = query.eq('status', status);
  const { data, error, count } = await query.order('created_at', { ascending: false }).order('id').range(from, from + limit - 1);
  check(error, 'Could not load the payouts.');
  const rows = data ?? [];
  const [accounts, stores] = await Promise.all([
    byId('merchant_payout_accounts', 'id, kind, masked', rows.map((r) => r.account_id)),
    admin ? byId('stores', 'id, name', rows.map((r) => r.store_id)) : new Map(),
  ]);
  return { payouts: rows.map((row) => toPayout({ ...row, account: accounts.get(row.account_id), store: stores.get(row.store_id) }, { admin })), total: count ?? 0 };
}

async function byId(table, columns, ids) {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Map();
  const { data, error } = await supabaseAdmin.from(table).select(columns).in('id', wanted);
  if (error) throw internal('Could not load the payout details.');
  return new Map((data ?? []).map((row) => [row.id, row]));
}

export const listForStore = (store, query) => payoutPage(store.id, query);

/** Every line of the ledger, newest first, with the balance after it. */
export async function statement(storeId, { page, limit }) {
  const from = (page - 1) * limit;
  const { data, error, count } = await supabaseAdmin
    .from('merchant_payable_entries')
    .select('id, kind, amount_paise, balance_after_paise, order_id, payout_id, available_at, note, created_at', { count: 'exact' })
    .eq('store_id', storeId).eq('live', live())
    .order('created_at', { ascending: false }).order('id').range(from, from + limit - 1);
  check(error, 'Could not load the statement.');
  const orders = await byId('orders', 'id, order_number', (data ?? []).map((row) => row.order_id));
  return {
    lines: (data ?? []).map((row) => ({
      id: row.id, kind: row.kind, label: KIND_LABELS[row.kind], amountPaise: row.amount_paise, balanceAfterPaise: row.balance_after_paise,
      order: row.order_id ? { id: row.order_id, orderNumber: orders.get(row.order_id)?.order_number ?? null } : null,
      payoutId: row.payout_id ?? null, note: row.note ?? null, availableAt: row.available_at, at: row.created_at,
    })),
    total: count ?? 0,
  };
}

const maskAccount = (input) => {
  if (input.kind === 'bank') return `XXXX${input.accountNumber.slice(-4)}`;
  const [name, handle] = input.vpa.split('@');
  return `${name.slice(0, 2)}***@${handle}`;
};

/** `PUT …/payouts/account`. The number goes to the payout partner and is not kept. An admin approves it before it is used. */
export async function saveAccount(store, merchant, input) {
  await settingsRow(); // Before anything is sent out: is 0070 applied?
  const provider = payoutProvider();
  const isLive = provider.live();
  let made;
  try {
    made = await provider.createAccount({ ...input, reference: randomUUID() });
  } catch (error) {
    if (error instanceof PayoutUnavailable) throw new AppError(503, 'PAYOUT_PARTNER_UNAVAILABLE', 'Our payout partner is not answering. Please try again in a minute.');
    throw error;
  }
  if (made.refused) throw unprocessable('ACCOUNT_REFUSED', made.refused);
  const { error } = await supabaseAdmin.rpc('save_merchant_payout_account', {
    p_store_id: store.id, p_live: isLive, p_provider: provider.NAME, p_kind: input.kind, p_holder_name: input.holderName, p_masked: maskAccount(input),
    p_ifsc: input.kind === 'bank' ? input.ifsc : null, p_contact_ref: made.contactRef, p_fund_account_ref: made.fundAccountRef, p_created_by: merchant.id,
  });
  check(error, 'Could not save the payout account.');
  // The owner hears of every change, in case it was not them.
  await emitToStore(store.id, { type: 'payout_update', title: `Payout account ${maskAccount(input)} was added`, body: 'CPSE will check it before using it. If this was not you, change your password and contact CPSE.' });
  return summary(store);
}

// ── Admin ───────────────────────────────────────────────────────────────────

export async function overview() {
  const isLive = live();
  const { data, error } = await supabaseAdmin.rpc('merchant_payout_totals', { p_live: isLive });
  if (isMissing(error)) return { ready: false };
  if (error) throw internal('Could not load the payout totals.');
  return {
    ready: true, testMode: !isLive, provider: env.PAYOUT_PROVIDER, settings: toSettings(await settingsRow()),
    totals: {
      owedPaise: data.owed_paise, overpaidPaise: data.overpaid_paise, onTheWayPaise: data.on_the_way_paise, paid30DaysPaise: data.paid_30_days_paise,
      commission30DaysPaise: data.commission_30_days_paise, commissionTax30DaysPaise: data.commission_tax_30_days_paise, accountsWaiting: data.accounts_waiting, needsAttention: data.needs_attention, heldOrders: data.held_orders,
    },
  };
}

/** Orders already completed keep the commission and hold they were completed under. */
async function countUnderOldRules(settings) {
  if (!settings.starts_at) return;
  try {
    await countOrders({ askGateway: false }); // a held order remembers its rules
  } catch {
    throw internal('Finished orders could not be counted first, so nothing was changed. Please try again.');
  }
}

export async function saveSettings(admin, input) {
  const before = await settingsRow();
  await countUnderOldRules(before);
  const { error } = await supabaseAdmin.from('merchant_payout_settings').update({
    is_enabled: input.isEnabled, commission_bps: input.commissionBps, commission_tax_bps: input.commissionTaxBps, hold_days: input.holdDays, min_payout_paise: input.minPayoutPaise, updated_by: admin.id,
    // Only orders completed from the first switch-on are counted.
    ...(input.isEnabled && !before.starts_at ? { starts_at: new Date().toISOString() } : {}),
  }).eq('id', 1);
  check(error, 'Could not save the payout settings.');
  await recordAdminAction(admin, { action: 'payout_settings_changed', targetType: 'settings', details: { before: toSettings(before), after: input } });
  return overview();
}

export async function shops({ filter, search, page, limit }) {
  const { data, error } = await supabaseAdmin.rpc('merchant_payout_shops', {
    p_live: live(), p_filter: filter, p_search: search ?? null, p_limit: limit, p_offset: (page - 1) * limit,
  });
  check(error, 'Could not load the shops.');
  const rows = data ?? [];
  return {
    shops: rows.map((row) => ({
      store: { id: row.store_id, name: row.store_name, city: row.city ?? null },
      owedPaise: Number(row.balance_paise), availablePaise: Number(row.available_paise), onTheWayPaise: Number(row.open_payout_paise ?? 0),
      account: row.approved_account ?? null, accountWaiting: Boolean(row.pending_account_id), isPaused: row.is_paused, commissionBps: row.commission_bps ?? null,
      lastPayout: row.last_status ? { status: row.last_status, statusLabel: STATUS_LABELS[row.last_status], at: row.last_at } : null, needsAttention: row.needs_attention,
    })),
    total: Number(rows[0]?.total_count ?? 0),
  };
}

async function storeRow(storeId) {
  const { data, error } = await supabaseAdmin.from('stores').select('id, name, city').eq('id', storeId).maybeSingle();
  if (error) throw internal('Could not load the store.');
  if (!data) throw notFound('Store');
  return data;
}

export async function shop(storeId) {
  const store = await storeRow(storeId);
  const set = await settingsRow();
  const [{ accounts, ...now }, terms, kyc, recent, lines] = await Promise.all([
    figures(storeId, live()),
    termsRow(storeId),
    // To compare with the name on the bank account.
    supabaseAdmin.from('store_verifications').select('legal_name, owner_name').eq('store_id', storeId).maybeSingle(),
    payoutPage(storeId, { page: 1, limit: 10 }, { admin: true }),
    statement(storeId, { page: 1, limit: 30 }),
  ]);
  return {
    store: { id: store.id, name: store.name, city: store.city ?? null }, testMode: !live(), ...now,
    verifiedNames: { legalName: kyc.data?.legal_name ?? null, ownerName: kyc.data?.owner_name ?? null },
    accountHistory: accounts.map(toAccount),
    terms: { commissionBps: terms?.commission_bps ?? null, platformCommissionBps: set.commission_bps, isPaused: terms?.is_paused ?? false, pauseReason: terms?.pause_reason ?? null },
    // What "pay now" would send; UPI carries at most 1 lakh rupees at a time.
    payNowPaise: Math.max(0, now.account?.kind === 'upi' ? Math.min(now.balance.availablePaise, 10_000_000) : now.balance.availablePaise),
    payouts: recent.payouts, lines: lines.lines,
  };
}

export async function saveTerms(admin, storeId, { commissionBps, isPaused, reason }) {
  const store = await storeRow(storeId);
  await countUnderOldRules(await settingsRow());
  const { error } = await supabaseAdmin.from('merchant_payout_terms').upsert(
    { store_id: storeId, commission_bps: commissionBps, is_paused: isPaused, pause_reason: isPaused ? reason : null, updated_by: admin.id }, { onConflict: 'store_id' });
  check(error, 'Could not save the terms.');
  await recordAdminAction(admin, { action: 'payout_terms_changed', targetType: 'store', targetId: storeId, targetLabel: store.name, reason, details: { commissionBps, isPaused } });
  return shop(storeId);
}

export async function decideAccount(admin, accountId, approve, { reason } = {}) {
  const { data: row, error: loadError } = await supabaseAdmin.from('merchant_payout_accounts').select('id, store_id, live, masked').eq('id', accountId).maybeSingle();
  check(loadError, 'Could not load the account.');
  if (!row) throw notFound('Payout account');
  const { data: result, error } = await supabaseAdmin.rpc('decide_merchant_payout_account', { p_account_id: accountId, p_approve: approve, p_by: admin.id, p_reason: reason ?? null });
  check(error, 'Could not save the decision.');
  if (result === 'not_found') throw notFound('Payout account');
  if (result === 'already_decided') throw conflict('This account has already been decided, or the shop has sent a newer one.');
  const store = await storeRow(row.store_id);
  await recordAdminAction(admin, {
    action: approve ? 'payout_account_approved' : 'payout_account_rejected', targetType: 'store', targetId: store.id, targetLabel: store.name, reason: reason ?? null, details: { account: row.masked },
  });
  await emitToStore(store.id, approve
    ? { type: 'payout_update', title: `Payouts will go to ${row.masked}`, body: 'CPSE has approved your payout account.', dedupeKey: `payout-account:${row.id}` }
    : { type: 'payout_update', title: `Payout account ${row.masked} was not approved`, body: reason, dedupeKey: `payout-account:${row.id}` });
  return shop(store.id);
}

const REFUSALS = {
  switched_off: 'Payouts are switched off. Switch them on first.',
  paused: 'Payouts to this shop are paused.',
  suspended: 'This shop’s account is suspended.',
  already_open: 'A payout to this shop is already on its way.',
  needs_review: 'Check the payout marked for review first: it may already have been paid.',
  no_account: 'This shop has no approved payout account.',
  nothing_due: 'Nothing can be paid out to this shop yet.',
};

/** `POST /admin/payouts/shops/:storeId/pay`: now, instead of waiting for the daily run, or again after one failed. */
export async function payNow(admin, storeId, { amountPaise }) {
  const store = await storeRow(storeId);
  const { data: made, error } = await supabaseAdmin.rpc('create_merchant_payout', {
    p_store_id: storeId, p_live: live(), p_provider: env.PAYOUT_PROVIDER, p_source: 'admin', p_requested_by: admin.id, p_expected_paise: amountPaise,
  });
  if (error?.code === '23505') throw conflict(REFUSALS.already_open);
  check(error, 'Could not start the payout.');
  if (made.result === 'amount_changed') throw new AppError(409, 'AMOUNT_CHANGED', 'What can be paid to this shop has changed. Nothing was sent. Check the amount again.');
  if (made.result !== 'created') throw conflict(REFUSALS[made.result] ?? 'This payout cannot be made now.');
  await recordAdminAction(admin, { action: 'merchant_payout_started', targetType: 'store', targetId: storeId, targetLabel: store.name, details: { amountPaise, payoutId: made.payout_id } });
  try {
    await sendPayout(await loadPayout(made.payout_id));
  } catch (reason) {
    // It exists and will be sent by the job; saying "failed" would invite a second one.
    logger.warn('A payout started by an admin waits for the next run', { payoutId: made.payout_id, reason: reason?.message });
  }
  return shop(storeId);
}

/** A signed correction, e.g. for goods returned after the order was complete. The same key again changes nothing. */
export async function adjust(admin, storeId, { amountPaise, note, key }) {
  const store = await storeRow(storeId);
  const { data: before } = await supabaseAdmin.from('merchant_payable_entries').select('id').eq('idempotency_key', `adjustment:${storeId}:${key}`).maybeSingle();
  const { error } = await supabaseAdmin.rpc('post_merchant_payable', {
    p_store_id: storeId, p_live: live(), p_kind: 'adjustment', p_amount_paise: amountPaise, p_key: `adjustment:${storeId}:${key}`, p_note: note, p_recorded_by: admin.id,
  });
  if (error?.message?.includes('KEY_REUSED')) throw conflict('This correction was already saved with a different amount.');
  check(error, 'Could not save the correction.');
  if (!before) await recordAdminAction(admin, { action: 'merchant_payable_adjusted', targetType: 'store', targetId: storeId, targetLabel: store.name, reason: note, details: { amountPaise } });
  return shop(storeId);
}

const HOLD_LABELS = {
  no_payment: 'No paid payment was found for it.',
  mode_unknown: 'Its payment does not say whether it was real or test money.',
  paid_less: 'Less money was kept than the order’s total, because of a refund or a change.',
};

/** Finished orders whose share could not be worked out, oldest first. */
export async function holds({ page, limit }) {
  const from = (page - 1) * limit;
  const { data, error, count } = await supabaseAdmin.from('merchant_payable_holds')
    .select('order_id, store_id, reason, tries, last_tried_at, created_at', { count: 'exact' })
    .is('settled_at', null).order('created_at').order('order_id').range(from, from + limit - 1);
  check(error, 'Could not load the held orders.');
  const rows = data ?? [];
  const [orders, stores] = await Promise.all([
    byId('orders', 'id, order_number, total_paise', rows.map((r) => r.order_id)), byId('stores', 'id, name', rows.map((r) => r.store_id)),
  ]);
  return {
    holds: rows.map((row) => ({
      order: { id: row.order_id, orderNumber: orders.get(row.order_id)?.order_number ?? null, totalPaise: orders.get(row.order_id)?.total_paise ?? null },
      store: { id: row.store_id, name: stores.get(row.store_id)?.name ?? null },
      why: HOLD_LABELS[row.reason] ?? 'Something went wrong while counting it.', tries: row.tries, lastTriedAt: row.last_tried_at, since: row.created_at,
    })),
    total: count ?? 0,
  };
}

/** Dealt with by hand: it is not counted again. What is owed for it is added as a correction. */
export async function settleHold(admin, orderId, { note }) {
  const { data: result, error } = await supabaseAdmin.rpc('settle_merchant_payable_hold', { p_order_id: orderId, p_by: admin.id, p_note: note });
  check(error, 'Could not save this.');
  if (result !== 'done') throw notFound('Held order');
  const orders = await byId('orders', 'id, order_number', [orderId]);
  await recordAdminAction(admin, { action: 'payable_hold_settled', targetType: 'store', targetLabel: orders.get(orderId)?.order_number ?? null, reason: note, details: { orderId } });
  return overview();
}

export const listAll = (query) => payoutPage(null, query, { admin: true });

/** Someone has checked a payout the partner contradicted itself about. */
export async function markReviewed(admin, payoutId, { wasPaid, note }) {
  const { data: result, error } = await supabaseAdmin.rpc('resolve_merchant_payout_review', { p_payout_id: payoutId, p_was_paid: wasPaid, p_by: admin.id });
  check(error, 'Could not save this.');
  const data = result === 'done' ? await loadPayout(payoutId) : null;
  if (!data) throw notFound('Payout to review');
  const store = await storeRow(data.store_id);
  await recordAdminAction(admin, { action: 'merchant_payout_reviewed', targetType: 'store', targetId: store.id, targetLabel: store.name, reason: note, details: { payoutId, wasPaid } });
  return shop(store.id);
}
