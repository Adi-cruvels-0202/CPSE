import { supabaseAdmin } from './supabase.js';
import { logger } from './logger.js';
import { deliver } from './channels.js';
import { can } from './adminPermissions.js';

/**
 * Monitoring (migration 0065, spec §4.4): counts failures in a row of each
 * background job and each partner operation, and opens one admin alert when
 * something keeps failing. It closes by itself on the next success.
 *
 * Watching must never break what it watches: nothing here throws, and until
 * the migration is applied it simply records nothing.
 */

/** Failures in a row before admins are told. One lost answer is normal; three are not. */
export const ALERT_AFTER = 3;

const JOB_LABELS = {
  'expire-pending-orders': 'Expire unpaid orders',
  'reconcile-refunds': 'Check refunds',
  'merchant-payouts': 'Pay shops',
  'expire-offers': 'End offers',
  'low-stock-alerts': 'Low stock alerts',
  'expiry-alerts': 'Expiry alerts',
  'recurring-tasks': 'Recurring tasks',
  'reorder-reminders': 'Reorder reminders',
  'khata-reminders': 'Khata reminders',
  'points-expiry': 'Shop points expiry',
  'reward-coins-mature': 'Release pending coins',
  'reward-coins-expiry': 'Coin expiry',
  'voucher-reconciliation': 'Check vouchers',
  'delivery-reconciliation': 'Check deliveries',
  'rider-earnings-repair': 'Repair rider pay',
  'support-escalation': 'Escalate support',
  'abandoned-carts': 'Abandoned carts',
  'notification-deliveries': 'Send notifications',
  'job-health': 'Watch background jobs',
};
const SUBJECT_LABELS = { rapido: 'Rapido', uber_direct: 'Uber Direct', hubble: 'Hubble vouchers', mock: 'Test vouchers (mock)' };
const OPERATION_LABELS = {
  quote: 'price quotes', book: 'bookings', cancel: 'cancellations', status: 'status checks', issue: 'issuing vouchers', catalogue: 'brand list',
};

export function alertTitle({ kind, subject, operation }) {
  if (kind === 'job') return `Background job “${JOB_LABELS[subject] ?? subject}” keeps failing`;
  const name = SUBJECT_LABELS[subject] ?? subject;
  return operation ? `${name}: ${OPERATION_LABELS[operation] ?? operation} keep failing` : `${name} keeps failing`;
}

let warned = false;

export async function recordResult({ kind, subject, operation = '', ok, error = null }) {
  try {
    const { data, error: rpcError } = await supabaseAdmin.rpc('record_service_result', {
      p_kind: kind,
      p_subject: subject,
      p_operation: operation,
      p_ok: ok,
      p_error: error === null ? null : String(error).slice(0, 500),
      p_threshold: ALERT_AFTER,
    });
    if (rpcError) throw new Error(rpcError.message);
    // Not awaited: the caller may be a checkout or a booking, and emails are slow.
    if (data?.opened) {
      tellAdmins({ kind, subject, operation }).catch((err) => logger.warn('could not tell admins about an alert', { reason: err?.message }));
    }
  } catch (err) {
    // Once per process: a job every 30 seconds must not fill the log.
    if (!warned) logger.warn('monitoring is not recording; has migration 0065 been applied?', { reason: err?.message });
    warned = true;
  }
}

/** The alert itself is what admins see in the console; this adds an email where a channel is configured. */
async function tellAdmins(alert) {
  const title = alertTitle(alert);
  logger.error('admin alert opened', { kind: alert.kind, subject: alert.subject, operation: alert.operation || null });
  const { data } = await supabaseAdmin.from('platform_admins').select('email, role');
  for (const admin of (data ?? []).filter((a) => a.email && can(a.role ?? 'super_admin', 'alerts.view'))) {
    // The error text stays in the console: it may carry a partner's own words.
    const outcome = await deliver('email', { to: admin.email, title: `CPSE: ${title}`, body: 'Open Admin → Alerts for the details.' });
    if (outcome.status === 'skipped') return;
    if (outcome.status === 'failed') logger.warn('could not email an admin alert', { reason: outcome.error });
  }
}

/**
 * The same adapter, with each named operation's outcome recorded. A returned
 * answer is a success even when it is "no" (not serviceable, refused): only a
 * thrown error, or an answer marked `providerFault`, means the partner failed.
 */
export function monitored(kind, subject, adapter, operations) {
  const wrapped = { ...adapter };
  for (const operation of operations) {
    wrapped[operation] = async (...args) => {
      let answer;
      try {
        answer = await adapter[operation](...args);
      } catch (error) {
        await recordResult({ kind, subject, operation, ok: false, error: error?.message });
        throw error;
      }
      const fault = Boolean(answer?.providerFault);
      await recordResult({ kind, subject, operation, ok: !fault, error: fault ? answer.reason : null });
      return answer;
    };
  }
  return wrapped;
}
