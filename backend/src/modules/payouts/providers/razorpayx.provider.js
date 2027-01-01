import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { internal, unauthorized } from '../../../lib/errors.js';
import { PayoutUnavailable } from './providerError.js';

/**
 * RazorpayX payouts (https://razorpay.com/docs/api/x/payouts). Off unless
 * PAYOUT_PROVIDER=razorpayx.
 *
 * A payout carries our id twice: as X-Payout-Idempotency, so a repeat of the
 * same request is the same payout, and as reference_id, so one whose answer
 * was lost can be found again. Errors never carry what was sent, because a
 * request can hold a bank account number.
 */

export const NAME = 'razorpayx';
export const webhookHeaders = { signature: 'x-razorpay-signature', eventId: 'x-razorpay-event-id' };

const API = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = 8000;
/** IMPS carries up to 5 lakh rupees; more goes by NEFT. */
const IMPS_LIMIT_PAISE = 50_000_000;

function keys() {
  const id = env.RAZORPAYX_KEY_ID ?? env.RAZORPAY_KEY_ID;
  const secret = env.RAZORPAYX_KEY_ID ? env.RAZORPAYX_KEY_SECRET : env.RAZORPAY_KEY_SECRET;
  if (!id || !secret || !env.RAZORPAYX_ACCOUNT_NUMBER) throw internal('RazorpayX is not configured.');
  return { id, secret, account: env.RAZORPAYX_ACCOUNT_NUMBER };
}

export const live = () => keys().id.startsWith('rzp_live_');
export const debitRef = () => keys().account;

async function request(method, path, { body, headers = {} } = {}) {
  const { id, secret } = keys();
  let res;
  let json;
  try {
    res = await fetch_(`${API}${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    json = await res.json();
  } catch (error) {
    throw new PayoutUnavailable(error?.name === 'TimeoutError' ? 'RazorpayX did not answer in time.' : 'RazorpayX could not be reached.');
  }
  // Our keys, our server's IP or the rate limit: nothing about this payout is decided.
  // 409 is a repeat of a request that is still being handled.
  if (res.status >= 500 || [401, 403, 404, 408, 409, 429].includes(res.status)) {
    throw new PayoutUnavailable(`RazorpayX answered HTTP ${res.status}.`, { notSent: [401, 403, 429].includes(res.status) });
  }
  return { ok: res.ok, json, reason: String(json?.error?.description ?? '').slice(0, 300) || null, field: json?.error?.field ?? null };
}
// This module exports its own `fetch`.
const fetch_ = (...args) => globalThis.fetch(...args);

/** Names may hold letters, digits, spaces and a few marks, and must not end with a mark. */
const cleanName = (name) => name.normalize('NFKD').replace(/[^A-Za-z0-9 ’\-_/().]/g, '').replace(/\s+/g, ' ').trim().slice(0, 50).replace(/[^A-Za-z0-9.]+$/, '');

export async function createAccount({ reference, kind, holderName, accountNumber, ifsc, vpa }) {
  const name = cleanName(holderName);
  if (name.length < 3) return { refused: 'Write the account holder’s name in English letters, as on the bank passbook.' };
  const contact = await request('POST', '/contacts', { body: { name, type: 'vendor', reference_id: reference } });
  if (!contact.ok) return { refused: 'The payout partner did not accept this name. Check it and try again.' };
  const account = await request('POST', '/fund_accounts', {
    body: {
      contact_id: contact.json.id,
      ...(kind === 'bank'
        ? { account_type: 'bank_account', bank_account: { name, ifsc, account_number: accountNumber } }
        : { account_type: 'vpa', vpa: { address: vpa } }),
    },
  });
  if (!account.ok) {
    return { refused: kind === 'bank' ? 'The payout partner did not accept this account. Check the account number and IFSC.' : 'The payout partner did not accept this UPI ID. Check it and try again.' };
  }
  return { contactRef: contact.json.id, fundAccountRef: account.json.id };
}

const STATUS = {
  queued: 'processing', pending: 'processing', scheduled: 'processing', processing: 'processing',
  processed: 'paid', reversed: 'reversed', failed: 'failed', rejected: 'failed', cancelled: 'failed',
};

const toAnswer = (item) => ({
  // A state we do not know is not an end: keep asking.
  status: STATUS[item.status] ?? 'processing',
  providerStatus: String(item.status ?? '').slice(0, 40) || null,
  providerRef: item.id,
  utr: item.utr ?? null,
  reason: String(item.status_details?.description ?? '').slice(0, 300) || null,
  amountPaise: item.amount,
});

export async function send({ reference, amountPaise, kind, fundAccountRef, debitRef: account, retry }) {
  // An earlier try whose answer never came may have been accepted.
  if (retry) {
    const found = await fetch({ reference, debitRef: account });
    if (found) return found;
  }
  const made = await request('POST', '/payouts', {
    headers: { 'x-payout-idempotency': reference },
    body: {
      account_number: account,
      fund_account_id: fundAccountRef,
      amount: amountPaise,
      currency: 'INR',
      mode: kind === 'upi' ? 'UPI' : amountPaise <= IMPS_LIMIT_PAISE ? 'IMPS' : 'NEFT',
      purpose: 'payout',
      // Short of money: it waits there and goes when the account is topped up.
      queue_if_low_balance: true,
      reference_id: reference,
      narration: 'CPSE payout',
    },
  });
  if (!made.ok) {
    // Reusing a key is also refused, and that means the first one DID arrive.
    if (retry) throw new PayoutUnavailable(`RazorpayX refused a repeated payout: ${made.reason}`, { refused: true });
    // Refused because of our own account: no shop did anything wrong, so nothing fails.
    if (made.field === 'account_number' || /debit account|your account|ip address|allowlist|whitelist/i.test(made.reason ?? '')) {
      throw new PayoutUnavailable(`RazorpayX refused our account: ${made.reason}`, { notSent: true });
    }
    return { status: 'failed', providerStatus: 'refused', providerRef: null, utr: null, reason: made.reason };
  }
  return toAnswer(made.json);
}

export async function fetch({ reference, providerRef, debitRef: account }) {
  if (providerRef) {
    const one = await request('GET', `/payouts/${encodeURIComponent(providerRef)}`);
    if (!one.ok) throw new PayoutUnavailable(one.reason ?? 'RazorpayX refused to show a payout.');
    return toAnswer(one.json);
  }
  const list = await request('GET', `/payouts?account_number=${encodeURIComponent(account ?? keys().account)}&reference_id=${encodeURIComponent(reference)}`);
  if (!list.ok) throw new PayoutUnavailable(list.reason ?? 'RazorpayX refused to list payouts.');
  const mine = (list.json.items ?? []).find((item) => item.reference_id === reference);
  return mine ? toAnswer(mine) : null;
}

/** Checks the signature over the exact bytes sent. The event only says which payout to ask about. */
export function readWebhook({ rawBody, signature, eventId }) {
  if (!env.RAZORPAYX_WEBHOOK_SECRET) throw internal('RazorpayX webhooks are not configured.');
  const expected = crypto.createHmac('sha256', env.RAZORPAYX_WEBHOOK_SECRET).update(rawBody ?? '', 'utf8').digest();
  const given = Buffer.from(String(signature ?? ''), 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(expected, given)) throw unauthorized('The webhook signature did not match.');
  const body = JSON.parse(rawBody);
  const payout = body.payload?.payout?.entity;
  return {
    eventId: eventId || `sha256:${crypto.createHash('sha256').update(rawBody).digest('hex')}`,
    eventType: String(body.event ?? 'unknown').slice(0, 60),
    reference: payout?.reference_id ?? null,
    providerRef: payout?.id ?? null,
  };
}
