import * as rewards from '../modules/rewards/rewards.service.js';
import * as vouchers from '../modules/vouchers/voucher.service.js';
import * as delivery from '../modules/delivery/delivery.service.js';
import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '../lib/supabase.js';
import { logger } from '../lib/logger.js';
import { env } from '../config/env.js';
import { deliver } from '../lib/channels.js';
import { recordResult } from '../lib/serviceHealth.js';
import { reconcileRefunds } from '../modules/refunds/refund.service.js';
import { reconcilePayments } from '../modules/payments/payment.service.js';
import { runMerchantPayouts } from '../modules/payouts/payoutRun.service.js';
import { expireOffers } from '../modules/offers/offer.service.js';
import * as automation from '../modules/automation/automation.service.js';
import { escalateUnanswered } from '../modules/messaging/messaging.service.js';
import { recordAbandonedCarts } from '../modules/engagement/cartEvents.js';

/**
 * Scheduled operations — roadmap Phase C, §7 (jobs idempotent, safe to retry).
 *
 * Each job takes a short lease before it runs (acquire_job_lease, migration
 * 0043), so several app instances can all run the scheduler and each job still
 * runs one at a time; every run is logged in job_runs with its summary or its
 * error. Every job is itself idempotent, so a crash halfway is fixed by the
 * next run, never doubled.
 */

const MAX_DELIVERY_ATTEMPTS = 5;

/** SMS / WhatsApp / email attempts, with backoff, recording every outcome. */
export async function runDeliveries({ now = new Date(), fetchImpl } = {}) {
  const { data, error } = await supabaseAdmin
    .from('notification_deliveries')
    .select('id, notification_id, channel, status, attempts')
    .in('status', ['pending', 'failed'])
    .lte('next_attempt_at', now.toISOString())
    .limit(200);
  if (error) throw new Error(error.message);
  const summary = { sent: 0, skipped: 0, failed: 0 };
  for (const delivery of data ?? []) {
    if (delivery.channel === 'in_app' || delivery.attempts >= MAX_DELIVERY_ATTEMPTS) continue;
    const { data: notification } = await supabaseAdmin
      .from('notifications')
      .select('customer_id, title, body')
      .eq('id', delivery.notification_id)
      .maybeSingle();
    if (!notification) continue;
    const { data: customer } = await supabaseAdmin.from('customers').select('phone, email').eq('id', notification.customer_id).maybeSingle();
    const to = delivery.channel === 'email' ? customer?.email : customer?.phone;
    const outcome = to
      ? await deliver(delivery.channel, { to, title: notification.title, body: notification.body }, fetchImpl ? { fetchImpl } : {})
      : { status: 'skipped', error: `No ${delivery.channel === 'email' ? 'email address' : 'phone number'} on the account.` };
    const attempts = delivery.attempts + 1;
    const retry = outcome.status === 'failed' && attempts < MAX_DELIVERY_ATTEMPTS;
    await supabaseAdmin
      .from('notification_deliveries')
      .update({
        status: outcome.status,
        attempts,
        last_error: outcome.error ?? null,
        provider_ref: outcome.providerRef ?? null,
        delivered_at: outcome.status === 'sent' ? now.toISOString() : null,
        // Exponential backoff: 2, 4, 8, 16 minutes.
        next_attempt_at: retry ? new Date(now.getTime() + 2 ** attempts * 60_000).toISOString() : null,
      })
      .eq('id', delivery.id)
      .eq('attempts', delivery.attempts);
    summary[outcome.status === 'sent' ? 'sent' : outcome.status === 'skipped' ? 'skipped' : 'failed'] += 1;
  }
  return summary;
}

async function expirePendingOrders() {
  const { data, error } = await supabaseAdmin.rpc('expire_stale_pending_orders', { p_older_than: '2 hours' });
  if (error) throw new Error(error.message);
  return { expired: (data ?? []).length };
}

/** A run still open after this long was cut off (a crash or a deploy); no job takes near it. */
const RUN_LOST_AFTER_MS = 60 * 60_000;

/**
 * Closes runs that never finished, and counts one against the job unless it
 * has succeeded since: a deploy cutting off one run is normal, a job that
 * takes the process down every time is not.
 */
export async function closeLostRuns({ now = new Date() } = {}) {
  const { data, error } = await supabaseAdmin
    .from('job_runs').select('id, job, started_at').eq('status', 'running')
    .lt('started_at', new Date(now.getTime() - RUN_LOST_AFTER_MS).toISOString()).order('started_at', { ascending: false }).limit(200);
  if (error) throw new Error(error.message);
  const summary = { closed: 0, counted: 0 };
  const newest = new Map();
  for (const run of data ?? []) {
    const { data: closed } = await supabaseAdmin
      .from('job_runs').update({ status: 'failed', finished_at: now.toISOString(), error: 'The run never finished.' })
      .eq('id', run.id).eq('status', 'running').select('id').maybeSingle();
    if (!closed) continue;
    summary.closed += 1;
    if (!newest.has(run.job)) newest.set(run.job, run);
  }
  for (const [job, run] of newest) {
    const { data: since } = await supabaseAdmin
      .from('job_runs').select('id').eq('job', job).eq('status', 'succeeded').gt('started_at', run.started_at).limit(1);
    if (since?.length) continue;
    await recordResult({ kind: 'job', subject: job, ok: false, error: 'The run never finished.' });
    summary.counted += 1;
  }
  return summary;
}

export const JOBS = [
  { name: 'reconcile-payments', everySeconds: 300, run: (ctx) => reconcilePayments(ctx) },
  { name: 'expire-pending-orders', everySeconds: 300, run: expirePendingOrders },
  { name: 'reconcile-refunds', everySeconds: 120, run: (ctx) => reconcileRefunds(ctx) },
  { name: 'merchant-payouts', everySeconds: 300, run: (ctx) => runMerchantPayouts(ctx) },
  { name: 'expire-offers', everySeconds: 300, run: async (ctx) => ({ ended: await expireOffers(ctx) }) },
  { name: 'low-stock-alerts', everySeconds: 900, run: automation.runLowStockAlerts },
  { name: 'expiry-alerts', everySeconds: 3600, run: automation.runExpiryAlerts },
  { name: 'recurring-tasks', everySeconds: 60, run: automation.runRecurringTasks },
  { name: 'reorder-reminders', everySeconds: 3600, run: automation.runReorderReminders },
  { name: 'khata-reminders', everySeconds: 3600, run: automation.runKhataReminders },
  { name: 'points-expiry', everySeconds: 86_400, run: automation.runPointsExpiry },
  { name: 'reward-coins-mature', everySeconds: 3600, run: rewards.runMaturing },
  { name: 'reward-coins-expiry', everySeconds: 86_400, run: rewards.runExpiry },
  { name: 'voucher-reconciliation', everySeconds: 120, run: vouchers.reconcile },
  { name: 'delivery-reconciliation', everySeconds: 30, run: delivery.reconcile },
  { name: 'rider-earnings-repair', everySeconds: 600, run: delivery.repairRiderEarnings },
  { name: 'support-escalation', everySeconds: 900, run: escalateUnanswered },
  { name: 'abandoned-carts', everySeconds: 3600, run: recordAbandonedCarts },
  { name: 'notification-deliveries', everySeconds: 60, run: runDeliveries },
  { name: 'job-health', everySeconds: 600, run: closeLostRuns },
];

const holder = `${process.pid}-${randomUUID().slice(0, 8)}`;

/** Runs one job under its lease, logging the run. Returns its summary, or null if another instance holds it. */
export async function runJob(job, { now = new Date(), force = false } = {}) {
  if (!force) {
    const { data: acquired, error } = await supabaseAdmin.rpc('acquire_job_lease', {
      p_job: job.name,
      p_holder: holder,
      p_seconds: Math.max(30, Math.min(job.everySeconds, 600)),
    });
    if (error) throw new Error(error.message);
    if (!acquired) return null;
  }
  const { data: run } = await supabaseAdmin.from('job_runs').insert({ job: job.name }).select('id').maybeSingle();
  try {
    const summary = await job.run({ now });
    if (run) await supabaseAdmin.from('job_runs').update({ status: 'succeeded', finished_at: new Date().toISOString(), summary }).eq('id', run.id);
    await recordResult({ kind: 'job', subject: job.name, ok: true });
    return summary;
  } catch (error) {
    logger.error('job failed', { job: job.name, reason: error?.message });
    if (run) {
      await supabaseAdmin
        .from('job_runs')
        .update({ status: 'failed', finished_at: new Date().toISOString(), error: String(error?.message ?? error).slice(0, 1000) })
        .eq('id', run.id);
    }
    await recordResult({ kind: 'job', subject: job.name, ok: false, error: error?.message ?? error });
    return { error: String(error?.message ?? error) };
  }
}

/** Every job once, in order — `npm run db:maintenance` and tests. */
export async function runAllJobs({ now = new Date(), force = true } = {}) {
  const results = {};
  for (const job of JOBS) results[job.name] = await runJob(job, { now, force });
  return results;
}

let timers = [];

/** In-process scheduler. Started by server.js when JOBS_ENABLED. */
export function startScheduler() {
  if (!env.JOBS_ENABLED || env.isTest) return;
  for (const job of JOBS) {
    const interval = Math.max(job.everySeconds, env.JOBS_INTERVAL_SECONDS) * 1000;
    const tick = () => runJob(job).catch((error) => logger.error('scheduler tick failed', { job: job.name, reason: error?.message }));
    timers.push(setTimeout(tick, 5_000 + Math.random() * 10_000).unref());
    timers.push(setInterval(tick, interval).unref());
  }
  logger.info('scheduler started', { jobs: JOBS.map((j) => j.name) });
}

export function stopScheduler() {
  for (const timer of timers) clearInterval(timer);
  timers = [];
}
