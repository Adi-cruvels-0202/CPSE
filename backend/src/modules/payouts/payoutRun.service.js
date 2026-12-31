import { supabaseAdmin } from '../../lib/supabase.js';
import { logger } from '../../lib/logger.js';
import { env } from '../../config/env.js';
import { emitToStore } from '../notifications/merchantNotification.service.js';
import { paymentProvider } from '../payments/provider.js';
import { payoutProvider } from './providers/index.js';
import * as razorpayx from './providers/razorpayx.provider.js';

/**
 * Moving the money (migration 0070). The rules that must never be skipped live
 * in the database; this drives them:
 *
 *   count finished orders ─▶ finish payouts under way ─▶ start those that are due
 *
 * A payout exists, and its money is off the balance, before the partner hears
 * of it. An answer we did not get leaves it open to be asked about again; only
 * the partner saying "failed" or "reversed" gives the money back.
 */

const MISSING = new Set(['42P01', 'PGRST205', '42883', 'PGRST202']);
export const isMissing = (error) => Boolean(error && MISSING.has(error.code));

const COLUMNS =
  'id, store_id, account_id, live, provider, amount_paise, status, provider_status, provider_payout_ref, utr, failure_reason, attempts, debit_ref, maybe_sent, review_note, created_at, last_checked_at';
const RECHECK_PAID_FOR_MS = 5 * 86_400_000;
const RECHECK_PAID_EVERY_MS = 12 * 3_600_000;
const ASK_A_PERSON_AFTER = 4;
const PAGE = 500;
const BATCH = 100;

const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

const TOLD = {
  paid: (p, utr) => ({ title: `${rupees(p.amount_paise)} sent to your account`, body: utr ? `Bank reference ${utr}.` : null }),
  failed: (p) => ({ title: `A payout of ${rupees(p.amount_paise)} did not go through`, body: 'The money is still owed to you. CPSE has been told; check that your payout account is right.' }),
  reversed: (p) => ({ title: `A payout of ${rupees(p.amount_paise)} came back`, body: 'Your bank returned it. The money is still owed to you. Check that your payout account is right.' }),
};

/** Writes what the partner said. Returns the database's word for what that changed. */
async function apply(payout, answer) {
  if (answer.amountPaise !== undefined && answer.amountPaise !== payout.amount_paise) {
    throw new Error(`The payout partner has a different amount for payout ${payout.id}.`);
  }
  const { data: result, error } = await supabaseAdmin.rpc('record_merchant_payout_update', {
    p_payout_id: payout.id, p_status: answer.status, p_provider_status: answer.providerStatus ?? null,
    p_ref: answer.providerRef ?? null, p_utr: answer.utr ?? null, p_reason: answer.reason ?? null,
  });
  if (error) throw new Error('Could not record a payout update.');
  if (result === 'conflict') logger.error('A payout recorded as failed is paid according to the partner', { payoutId: payout.id });
  const ended = answer.status === 'reversed' && payout.status !== 'paid' ? 'failed' : answer.status;
  if (result === 'applied' && TOLD[ended]) {
    await emitToStore(payout.store_id, {
      type: 'payout_update', ...TOLD[ended](payout, answer.utr), payload: { payout_id: payout.id }, dedupeKey: `payout:${payout.id}:${ended}`,
    });
  }
  return result;
}

/** Hands a payout to the partner. Safe to repeat: the payout's id is its idempotency key. */
export async function sendPayout(payout, { lookOnly = false } = {}) {
  const provider = payoutProvider(payout.provider);
  if (provider.live() !== payout.live) throw new Error('A payout belongs to the other (test or live) mode.');
  const retry = payout.maybe_sent;
  const debitRef = (retry && payout.debit_ref) || provider.debitRef();
  if (lookOnly) {
    const found = retry ? await provider.fetch({ reference: payout.id, debitRef }) : null;
    return found ? apply(payout, found) : 'waiting';
  }
  const { data: account, error } = await supabaseAdmin
    .from('merchant_payout_accounts').select('kind, fund_account_ref').eq('id', payout.account_id).maybeSingle();
  if (error || !account) throw new Error('Could not load the payout account.');
  // Written down first, so a crash after this is known to have maybe sent it.
  const { data: noted, error: noteError } = await supabaseAdmin
    .from('merchant_payouts').update({ attempts: payout.attempts + 1, last_attempt_at: new Date().toISOString(), debit_ref: debitRef, maybe_sent: true })
    .eq('id', payout.id).eq('status', 'queued').eq('attempts', payout.attempts).select('id').maybeSingle();
  if (noteError) throw new Error('Could not note the payout attempt.');
  if (!noted) return 'ignored'; // someone else has sent it already
  let answer;
  try {
    answer = await provider.send({
      reference: payout.id, amountPaise: payout.amount_paise, kind: account.kind, fundAccountRef: account.fund_account_ref, debitRef, retry,
    });
  } catch (error) {
    // Turned away at the door, and no earlier try is in doubt: nothing was sent.
    const mine = () => supabaseAdmin.from('merchant_payouts');
    const ours = (query) => query.eq('id', payout.id).eq('status', 'queued').eq('attempts', payout.attempts + 1);
    if (error?.notSent && !retry) await ours(mine().update({ maybe_sent: false, debit_ref: null }));
    // Not found there, and refused each time: only the partner can say whether the first one arrived.
    if (error?.refused && payout.attempts + 1 >= ASK_A_PERSON_AFTER) {
      await ours(mine().update({ review_note: 'We do not know whether the payout partner received this payout, and it refuses to take it again. Ask them, quoting the payout id.' }));
    }
    throw error;
  }
  return apply(payout, answer);
}

/** Asks the partner where a payout stands. */
export async function checkPayout(payout) {
  const provider = payoutProvider(payout.provider);
  if (provider.live() !== payout.live) throw new Error('A payout belongs to the other (test or live) mode.');
  const answer = await provider.fetch({ reference: payout.id, providerRef: payout.provider_payout_ref, debitRef: payout.debit_ref });
  if (!answer) throw new Error('The payout partner does not know this payout.');
  const result = await apply(payout, answer);
  await supabaseAdmin.from('merchant_payouts').update({ last_checked_at: new Date().toISOString() }).eq('id', payout.id);
  return result;
}

export async function loadPayout(id) {
  const { data, error } = await supabaseAdmin.from('merchant_payouts').select(COLUMNS).eq('id', id).maybeSingle();
  if (error) throw new Error('Could not load the payout.');
  return data ?? null;
}

/** Made with the other kind of key (test or live), which the one we have now cannot see. */
function isOtherMode(payout) {
  try {
    return payoutProvider(payout.provider).live() !== payout.live;
  } catch {
    return true; // that partner is no longer set up
  }
}

async function everyRow(query) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query().range(from, from + PAGE - 1);
    if (error) throw new Error('Could not load payouts.');
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE) return rows;
  }
}

/**
 * Counts finished orders into what shops are owed. Also run before the rules
 * change, so an order gets the rules it was completed under. A payment that
 * does not say whether it was real is looked up at the gateway first.
 */
export async function countOrders({ askGateway = true } = {}) {
  const lately = new Date(Date.now() - 10 * 60_000).toISOString();
  const total = { counted: 0, held: 0 };
  const count = async () => {
    // Small batches, so no lock is held for long.
    for (let batch = 0; batch < 20; batch += 1) {
      const { data, error } = await supabaseAdmin.rpc('accrue_merchant_payables', { p_limit: BATCH });
      if (error) throw new Error('Finished orders could not be counted.');
      total.counted += data.accrued;
      total.held += data.held;
      if (data.seen < BATCH) return;
    }
  };
  await count();
  if (!askGateway) return total;
  const { data: unknown, error } = await supabaseAdmin.from('merchant_payable_holds').select('order_id')
    .eq('reason', 'mode_unknown').is('settled_at', null).gte('last_tried_at', lately).limit(BATCH);
  if (error) throw new Error('Could not load the held orders.');
  let found = 0;
  for (const { order_id: orderId } of unknown ?? []) if (await findMode(orderId)) found += 1;
  if (found) {
    total.held -= found;
    await count();
  }
  return total;
}

async function findMode(orderId) {
  const COLS = 'id, provider, provider_ref, raw_payload, parent_payment_id';
  try {
    const { data: child } = await supabaseAdmin.from('payments').select(COLS).eq('order_id', orderId).eq('status', 'paid')
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    const payment = child?.parent_payment_id
      ? (await supabaseAdmin.from('payments').select(COLS).eq('id', child.parent_payment_id).maybeSingle()).data
      : child;
    const live = payment ? await paymentProvider(payment.provider).modeOf(payment) : null;
    if (typeof live !== 'boolean') return false;
    const { error } = await supabaseAdmin.from('payments').update({ raw_payload: { ...payment.raw_payload, live } }).eq('id', payment.id);
    if (error) return false;
    // Due again now. The row stays: it holds the rules the order was completed under.
    const { error: dueError } = await supabaseAdmin.from('merchant_payable_holds').update({ last_tried_at: new Date(0).toISOString() }).eq('order_id', orderId).is('settled_at', null);
    return !dueError;
  } catch (reason) {
    logger.warn('Could not ask whether a payment was real', { orderId, reason: reason?.message });
    return false;
  }
}

/** The background job. Everything that can be done is done; what is left makes the run fail, which is how admins hear of it. */
export async function runMerchantPayouts({ now = new Date() } = {}) {
  const { data: settings, error } = await supabaseAdmin
    .from('merchant_payout_settings').select('is_enabled, starts_at, min_payout_paise').eq('id', 1).maybeSingle();
  if (isMissing(error)) return { ready: false };
  if (error) throw new Error('Could not load the payout settings.');
  const summary = { counted: 0, held: 0, sent: 0, checked: 0, started: 0, stuck: 0 };
  const problems = [];
  if (!settings?.starts_at) return summary;

  try {
    Object.assign(summary, await countOrders());
  } catch (reason) {
    problems.push(reason.message);
  }

  const attempt = async (payout, run) => {
    try {
      await run(payout);
      return true;
    } catch (reason) {
      summary.stuck += 1;
      logger.warn('A payout could not be moved on', { payoutId: payout.id, reason: reason?.message });
      return false;
    }
  };

  const open = await everyRow(() => supabaseAdmin.from('merchant_payouts').select(COLUMNS).in('status', ['queued', 'processing']).order('id'));
  let otherMode = 0;
  for (const payout of open) {
    if (isOtherMode(payout)) {
      // Left from testing: nothing to do. Real money we cannot follow: say so.
      if (payout.live) otherMode += 1;
      continue;
    }
    if (payout.status === 'queued') {
      // Switched off, or a person is asking about it: nothing new goes out, but one that may have gone is still followed up.
      if (await attempt(payout, (p) => sendPayout(p, { lookOnly: !settings.is_enabled || Boolean(p.review_note) }))) summary.sent += 1;
    } else if (await attempt(payout, checkPayout)) summary.checked += 1;
  }

  // A bank can send money back days after it was paid.
  const since = new Date(now.getTime() - RECHECK_PAID_FOR_MS).toISOString();
  const recent = await everyRow(() =>
    supabaseAdmin.from('merchant_payouts').select(COLUMNS).eq('status', 'paid').eq('provider', 'razorpayx').not('provider_payout_ref', 'is', null).gte('paid_at', since).order('id'));
  for (const payout of recent) {
    if (isOtherMode(payout)) continue;
    if (payout.last_checked_at && now.getTime() - Date.parse(payout.last_checked_at) < RECHECK_PAID_EVERY_MS) continue;
    if (await attempt(payout, checkPayout)) summary.checked += 1;
  }

  const live = payoutProvider().live();
  if (settings.is_enabled) {
    const due = await everyRow(() =>
      supabaseAdmin.from('merchant_payable_balances').select('store_id').eq('live', live).gte('balance_paise', settings.min_payout_paise).order('store_id'));
    for (const { store_id: storeId } of due) {
      const { data: made, error: makeError } = await supabaseAdmin.rpc('create_merchant_payout', {
        p_store_id: storeId, p_live: live, p_provider: env.PAYOUT_PROVIDER,
      });
      if (makeError) {
        summary.stuck += 1;
        logger.warn('A payout could not be started', { storeId, reason: makeError.message });
      } else if (made.result === 'created') {
        summary.started += 1;
        await attempt(await loadPayout(made.payout_id), sendPayout);
      }
    }
  }

  if (otherMode) problems.push(`${otherMode} real payout(s) are open, but the server is set to test payouts.`);
  if (summary.stuck) problems.push(`${summary.stuck} payout(s) could not be moved on. They are tried again.`);
  const { data: totals, error: totalsError } = await supabaseAdmin.rpc('merchant_payout_totals', { p_live: live });
  if (totalsError) problems.push('The payout totals could not be read.');
  if (totals?.held_orders) problems.push(`${totals.held_orders} finished order(s) could not be counted for their shop. See Admin → Payouts.`);
  if (live) {
    if (totals?.needs_attention) problems.push(`${totals.needs_attention} shop(s) have a payout that failed. See Admin → Payouts.`);
  }
  if (problems.length) throw new Error(problems.join(' '));
  return summary;
}

// ── Webhook ─────────────────────────────────────────────────────────────────

/**
 * RazorpayX says something changed. Events arrive late, twice and out of
 * order, so the event only names the payout; the partner is then asked how it
 * stands now. If that fails the event is refused, and RazorpayX sends it again.
 */
export async function handleWebhook({ rawBody, signature, eventId }) {
  const event = razorpayx.readWebhook({ rawBody, signature, eventId });
  const { data: row, error } = await supabaseAdmin
    .from('payment_webhook_events').insert({ provider: 'razorpayx', event_id: event.eventId, event_type: event.eventType }).select('id').maybeSingle();
  let rowId = row?.id ?? null;
  if (error?.code === '23505') {
    const { data: first } = await supabaseAdmin
      .from('payment_webhook_events').select('id, processed_at').eq('provider', 'razorpayx').eq('event_id', event.eventId).maybeSingle();
    if (first?.processed_at) return { applied: false, reason: 'DUPLICATE_EVENT' };
    rowId = first?.id ?? null;
  } else if (error) throw new Error('Could not record the webhook.');

  let result;
  const isOurs = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(event.reference ?? '');
  const payout = isOurs ? await loadPayout(event.reference) : null;
  if (!payout || payout.provider !== 'razorpayx') result = { applied: false, reason: event.reference || event.providerRef ? 'UNKNOWN_REFERENCE' : 'NOT_USED' };
  else {
    const changed = await checkPayout({ ...payout, provider_payout_ref: payout.provider_payout_ref ?? event.providerRef });
    result = { applied: changed === 'applied', ...(changed === 'applied' ? {} : { reason: changed.toUpperCase() }) };
  }
  if (rowId) {
    await supabaseAdmin.from('payment_webhook_events')
      .update({ processed_at: new Date().toISOString(), result: result.applied ? 'APPLIED' : result.reason }).eq('id', rowId);
  }
  return result;
}
