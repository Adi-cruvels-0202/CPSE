import crypto from 'node:crypto';
import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, internal, notFound } from '../../lib/errors.js';
import { env } from '../../config/env.js';
import { recordAdminAction } from '../admin/adminLog.js';
import { getSettings } from '../rewards/rewards.service.js';

/**
 * Referrals (migration 0055). Every customer has a code to share. A new
 * customer who enters one before their first order is linked to the referrer
 * once; when that first order completes, the database trigger
 * reward_referral gives both of them bonus coins through the coin ledger,
 * once, with the programme's pending window — so a cancelled or refunded
 * first order never pays out.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const newCode = () => Array.from(crypto.randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join('');
const firstName = (name) => (name ? String(name).trim().split(/\s+/)[0] : null);

/** The customer's code, made on first ask. Retries a rare collision. */
async function codeFor(customerId) {
  const { data, error } = await supabaseAdmin.from('referral_codes').select('code').eq('customer_id', customerId).maybeSingle();
  fail(error, 'Could not load your referral code.');
  if (data) return data.code;
  for (let i = 0; i < 5; i += 1) {
    const code = newCode();
    const { error: insertError } = await supabaseAdmin.from('referral_codes').insert({ customer_id: customerId, code });
    if (!insertError) return code;
    if (insertError.code !== '23505') fail(insertError, 'Could not make your referral code.');
    // Either the code was taken, or another request made ours: read again.
    const { data: again } = await supabaseAdmin.from('referral_codes').select('code').eq('customer_id', customerId).maybeSingle();
    if (again) return again.code;
  }
  throw internal('Could not make your referral code.');
}

async function hasOrders(customerId) {
  const { data, error } = await supabaseAdmin.from('orders').select('status').eq('customer_id', customerId);
  fail(error, 'Could not check your orders.');
  return (data ?? []).some((o) => !['cancelled', 'rejected', 'pending_payment'].includes(o.status));
}

/** `GET /me/referral` */
export async function myReferral(customer) {
  const settings = await getSettings();
  const code = await codeFor(customer.id);
  const [{ data: invited, error }, { data: mine }] = await Promise.all([
    supabaseAdmin.from('referrals').select('id, referee_id, status, created_at, rewarded_at').eq('referrer_id', customer.id).order('created_at', { ascending: false }).limit(50),
    supabaseAdmin.from('referrals').select('referrer_id, status').eq('referee_id', customer.id).maybeSingle(),
  ]);
  fail(error, 'Could not load your referrals.');
  const ids = (invited ?? []).map((r) => r.referee_id);
  const { data: people } = ids.length ? await supabaseAdmin.from('customers').select('id, full_name').in('id', ids) : { data: [] };
  const names = new Map((people ?? []).map((p) => [p.id, firstName(p.full_name)]));
  return {
    enabled: settings.referralEnabled,
    code,
    shareUrl: `${env.PUBLIC_APP_URL.replace(/\/$/, '')}/register?ref=${code}`,
    referrerBonus: settings.referrerBonus,
    refereeBonus: settings.refereeBonus,
    minOrderPaise: settings.referralMinOrderPaise,
    invited: (invited ?? []).map((r) => ({ id: r.id, name: names.get(r.referee_id) ?? 'A friend', status: r.status, joinedAt: r.created_at, rewardedAt: r.rewarded_at ?? null })),
    referredBy: mine ? { status: mine.status } : null,
    canEnterCode: settings.referralEnabled && !mine && !(await hasOrders(customer.id)),
  };
}

/** `POST /me/referral/apply` — a new customer enters a friend's code, once, before their first order. */
export async function applyCode(customer, { code }) {
  const settings = await getSettings();
  if (!settings.referralEnabled) throw new AppError(409, 'REFERRALS_OFF', 'Referrals are not running right now.');
  const clean = String(code).trim().toUpperCase();
  const { data: owner, error } = await supabaseAdmin.from('referral_codes').select('customer_id').eq('code', clean).maybeSingle();
  fail(error, 'Could not check the code.');
  if (!owner) throw new AppError(404, 'REFERRAL_CODE_INVALID', 'That referral code was not found.');
  if (owner.customer_id === customer.id) throw new AppError(409, 'REFERRAL_SELF', 'You cannot use your own code.');
  if (await hasOrders(customer.id)) throw new AppError(409, 'REFERRAL_TOO_LATE', 'Referral codes are for new customers, before their first order.');

  const { data: referrer } = await supabaseAdmin.from('customers').select('id, phone, suspended_at').eq('id', owner.customer_id).maybeSingle();
  if (!referrer || referrer.suspended_at) throw new AppError(404, 'REFERRAL_CODE_INVALID', 'That referral code was not found.');
  // The same phone on both accounts is one person, not a friend.
  if (referrer.phone && customer.phone && String(referrer.phone).replace(/\D/g, '').slice(-10) === String(customer.phone).replace(/\D/g, '').slice(-10)) {
    throw new AppError(409, 'REFERRAL_SELF', 'You cannot use your own code.');
  }
  if (settings.maxReferralsPerCustomer) {
    const { count } = await supabaseAdmin.from('referrals').select('id', { count: 'exact', head: true }).eq('referrer_id', owner.customer_id).neq('status', 'rejected');
    if ((count ?? 0) >= settings.maxReferralsPerCustomer) throw new AppError(409, 'REFERRAL_LIMIT', 'This code has been used as many times as allowed.');
  }

  const { error: insertError } = await supabaseAdmin.from('referrals').insert({ referrer_id: owner.customer_id, referee_id: customer.id, code: clean });
  if (insertError?.code === '23505') throw conflict('You have already used a referral code.');
  fail(insertError, 'Could not save the referral.');
  return myReferral(customer);
}

// ── Admin ───────────────────────────────────────────────────────────────────

export async function listReferrals({ status, page = 1, limit = 20 }) {
  const from = (page - 1) * limit;
  let query = supabaseAdmin.from('referrals').select('*', { count: 'exact' });
  if (status) query = query.eq('status', status);
  const { data, error, count } = await query.order('created_at', { ascending: false }).range(from, from + limit - 1);
  fail(error, 'Could not load referrals.');
  const ids = [...new Set((data ?? []).flatMap((r) => [r.referrer_id, r.referee_id]))];
  const { data: people } = ids.length ? await supabaseAdmin.from('customers').select('id, full_name, email, phone').in('id', ids) : { data: [] };
  const who = new Map((people ?? []).map((p) => [p.id, { id: p.id, name: p.full_name ?? null, email: p.email ?? null, phone: p.phone ?? null }]));
  return {
    referrals: (data ?? []).map((r) => ({
      id: r.id, code: r.code, status: r.status, referrer: who.get(r.referrer_id) ?? { id: r.referrer_id }, referee: who.get(r.referee_id) ?? { id: r.referee_id },
      referrerCoins: r.referrer_coins, refereeCoins: r.referee_coins, rejectedReason: r.rejected_reason ?? null, createdAt: r.created_at, rewardedAt: r.rewarded_at ?? null,
    })),
    total: count ?? 0,
  };
}

/** Stops a pending referral (fraud). A rewarded one is fixed with a coin adjustment instead. */
export async function rejectReferral(admin, referralId, { reason }) {
  const { data: row } = await supabaseAdmin.from('referrals').select('*').eq('id', referralId).maybeSingle();
  if (!row) throw notFound('Referral');
  if (row.status !== 'pending') throw conflict(row.status === 'rewarded' ? 'Already rewarded. Remove the coins with a wallet adjustment if needed.' : 'Already stopped.');
  const { data, error } = await supabaseAdmin
    .from('referrals').update({ status: 'rejected', rejected_reason: reason }).eq('id', referralId).eq('status', 'pending').select('id').maybeSingle();
  fail(error, 'Could not stop the referral.');
  if (!data) throw conflict('The referral changed. Refresh and try again.');
  await recordAdminAction(admin, { action: 'referral_rejected', targetType: 'referral', targetId: referralId, targetLabel: row.code, reason });
  return { rejected: true };
}
