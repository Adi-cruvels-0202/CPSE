import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { ProviderUnavailable } from './providerError.js';
import { AppError } from '../../../lib/errors.js';
import { logger } from '../../../lib/logger.js';

/**
 * Hubble gift vouchers (https://docs.myhubble.money/api).
 *
 *   - HUBBLE_BASE_URL: https://api.dev.myhubble.money (staging) or
 *     https://api.myhubble.money (production). Keys work on one only.
 *   - Sign in with POST /v1/partners/auth/login → a bearer token for about an
 *     hour; every call also carries a fresh X-REQUEST-ID (logged on failures).
 *   - Amounts are rupees (numbers); we keep paise and convert at the edge.
 *   - Orders debit a prefunded wallet. `referenceId` (our voucher order id) is
 *     the idempotency key: Hubble refuses a reused one with E160, even after a
 *     failure, so a repeat is answered by looking the order up, never by "failed".
 *
 * Safety rules this adapter keeps (the voucher service depends on them):
 *   - answer 'failed' ONLY when Hubble says no voucher exists for this order;
 *   - throw ProviderUnavailable on timeouts, network errors, 5xx and anything
 *     unexpected, so the coins are held until reconciliation knows.
 */

const paths = {
  login: '/v1/partners/auth/login',
  catalogue: '/v1/partners/products',
  order: '/v1/partners/orders',
  status: (reference) => `/v1/partners/orders/by-reference/${encodeURIComponent(reference)}`,
};

// Hubble's order statuses. FAILED and REVERSED give the wallet back; CANCELLED is Hubble's own.
const DONE_WITHOUT_VOUCHER = ['FAILED', 'CANCELLED', 'REVERSED'];
// Errors that mean "our account or Hubble's side", not this customer's order.
const PROVIDER_FAULTS = ['E101', 'E103', 'E300', 'E301', 'E303'];
// Face values offered for brands that take any amount, cut to the brand's limits (rupees).
const FLEXIBLE_STEPS = [100, 250, 500, 1000, 2000, 5000];

function configured() {
  if (!env.HUBBLE_BASE_URL || !env.HUBBLE_CLIENT_ID || !env.HUBBLE_CLIENT_SECRET) {
    throw new AppError(503, 'VOUCHER_PROVIDER_UNAVAILABLE', 'Hubble is not configured yet.');
  }
}

const base = () => env.HUBBLE_BASE_URL.replace(/\/+$/, '');

async function send(method, path, { body, bearer } = {}) {
  const requestId = crypto.randomUUID();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.HUBBLE_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${base()}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-request-id': requestId,
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (error) {
    throw new ProviderUnavailable(`Hubble did not answer: ${error.name === 'AbortError' ? 'timeout' : error.message}`);
  } finally {
    clearTimeout(timer);
  }
  const json = await res.json().catch(() => null);
  if (res.status >= 500 || res.status === 429) {
    logger.warn('hubble answered with a server error', { path, status: res.status, requestId, errorId: json?.id ?? null });
    throw new ProviderUnavailable(`Hubble answered ${res.status}.`);
  }
  return { status: res.status, json, requestId };
}

let token = null; // { value, refreshAt }
async function accessToken({ fresh = false } = {}) {
  if (!fresh && token && token.refreshAt > Date.now()) return token.value;
  const { status, json, requestId } = await send('POST', paths.login, {
    body: { clientId: env.HUBBLE_CLIENT_ID, clientSecret: env.HUBBLE_CLIENT_SECRET },
  });
  if (status !== 200 || !json?.token) {
    // Wrong keys, staging keys on production, or an IP Hubble has not allowed.
    logger.error('hubble sign-in failed', { status, requestId, code: json?.code ?? null });
    throw new ProviderUnavailable(`Hubble sign-in failed (${status}).`);
  }
  // Refresh at 80% of the lifetime, as Hubble advises.
  const lifeMs = Number(json.expiresInSecs ?? 3600) * 1000;
  token = { value: json.token, refreshAt: Date.now() + lifeMs * 0.8 };
  return token.value;
}

/** A signed-in call; a 401 (token expired early) signs in again once — nothing was done. */
async function call(method, path, body) {
  configured();
  const first = await send(method, path, { body, bearer: await accessToken() });
  if (first.status !== 401) return first;
  const again = await send(method, path, { body, bearer: await accessToken({ fresh: true }) });
  if (again.status === 401) throw new ProviderUnavailable('Hubble refused our credentials (401).');
  return again;
}

const toPaise = (rupees) => Math.round(Number(rupees) * 100);
const toRupees = (paise) => paise / 100;

/** Hubble's order → the voucher service's result shape. */
function toResult(json, expectedPaise = null) {
  const state = String(json?.status ?? '').toUpperCase();
  if (state === 'SUCCESS') {
    const vouchers = Array.isArray(json.vouchers) ? json.vouchers : [];
    if (vouchers.length !== 1) logger.warn('hubble returned an unexpected number of vouchers', { orderId: json.id, count: vouchers.length });
    const v = vouchers[0];
    // Depending on the card type, the number or the PIN may be absent. The code
    // a customer types is the card number, or the PIN when there is no number.
    const code = v?.cardNumber ?? v?.cardPin ?? null;
    if (expectedPaise && v?.amount != null && toPaise(v.amount) !== expectedPaise) {
      // Not the voucher the customer paid coins for: hold and let ops look.
      logger.error('hubble issued a voucher of a different value', { orderId: json.id, expectedPaise, amount: v.amount });
      return { status: 'pending' };
    }
    if (!code) {
      // Issued but unreadable: hold the coins and ask again later, never call it failed.
      logger.error('hubble reported success without a voucher code', { orderId: json.id });
      return { status: 'pending' };
    }
    return {
      status: 'issued',
      providerOrderRef: String(json.id ?? ''),
      code: String(code),
      pin: v.cardNumber && v.cardPin ? String(v.cardPin) : null,
      validUntil: v.validTill ?? null,
    };
  }
  if (DONE_WITHOUT_VOUCHER.includes(state)) {
    return { status: 'failed', reason: json?.failureReason ?? 'Hubble could not issue this voucher.' };
  }
  return { status: 'pending' }; // PROCESSING, or anything we do not know
}

/** Every brand Hubble offers us that is active and has a face value we can sell. */
export async function catalogue() {
  const { status, json } = await call('GET', paths.catalogue);
  if (status !== 200 || !Array.isArray(json?.data)) throw new AppError(502, 'VOUCHER_PROVIDER_ERROR', 'Hubble returned an unexpected catalogue.');
  return json.data
    .filter((b) => String(b?.status ?? '').toUpperCase() === 'ACTIVE')
    .map((b) => ({
      providerBrandId: String(b.id),
      name: b.title ?? b.name ?? String(b.id),
      category: Array.isArray(b.category) ? b.category[0] ?? null : b.category ?? null,
      description: b.brandDescription ?? null,
      terms: Array.isArray(b.termsAndConditions) ? b.termsAndConditions.join('\n') : null,
      logoUrl: b.logoUrl ?? b.thumbnailUrl ?? null,
      denominationsPaise: denominationsOf(b),
    }))
    .filter((b) => b.denominationsPaise.length > 0);
}

function denominationsOf(brand) {
  const r = brand.amountRestrictions ?? {};
  const min = Number(r.minVoucherAmount ?? r.minOrderAmount ?? 0);
  const maxes = [r.maxVoucherAmount, r.maxOrderAmount].map(Number).filter((n) => Number.isFinite(n) && n > 0);
  const max = maxes.length ? Math.min(...maxes) : Infinity;
  const fixed = String(brand.denominationType ?? '').toUpperCase() !== 'FLEXIBLE';
  const rupees = fixed ? (r.denominations ?? []) : FLEXIBLE_STEPS;
  const paise = rupees
    .map(Number)
    .filter((v) => Number.isFinite(v) && v >= min && v <= max)
    .map(toPaise)
    .filter((p) => Number.isInteger(p) && p > 0);
  return [...new Set(paise)].sort((a, b) => a - b);
}

/** Hubble allows letters and spaces in a name; a phone is 10 digits without +91. */
const cleanName = (name) => String(name ?? '').replace(/[^\p{L}\s.]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'CPSE customer';
function cleanPhone(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export async function issue({ reference, providerBrandId, amountPaise, customer }) {
  const rupees = toRupees(amountPaise);
  const { status, json, requestId } = await call('POST', paths.order, {
    productId: providerBrandId,
    referenceId: reference,
    amount: rupees,
    denominationDetails: [{ denomination: rupees, quantity: 1 }],
    // Only what Hubble needs for a customer order, never more.
    customerDetails: {
      name: cleanName(customer?.name),
      phoneNumber: cleanPhone(customer?.phone) ?? undefined,
      email: customer?.email ?? undefined,
    },
  });

  if (status >= 400) {
    const errorId = json?.id ?? null;
    // This reference is already an order at Hubble (a retry after a lost
    // answer): its real outcome decides, never "failed".
    if (errorId === 'E160' || errorId === 'E304') {
      const known = await statusOf(reference, amountPaise);
      if (known.status === 'issued' || known.status === 'failed') return known;
      throw new ProviderUnavailable('Hubble already has this order; its outcome is not known yet.');
    }
    logger.warn('hubble refused a voucher order', { reference, status, errorId, code: json?.code ?? null, requestId });
    // Only Hubble's own coded refusal (stock, limits, brand paused, wallet empty)
    // means no voucher was made. Any other 4xx (a proxy's 408, 413…) is unknown.
    if (!(status === 400 || status === 404) || !errorId) {
      throw new ProviderUnavailable(`Hubble answered ${status} without an error code.`);
    }
    return {
      status: 'failed',
      reason: json?.message ?? `Hubble refused the order (${status}).`,
      providerFault: PROVIDER_FAULTS.includes(errorId),
    };
  }
  const result = toResult(json, amountPaise);
  if (result.status === 'pending') throw new ProviderUnavailable('Hubble is still processing the voucher.');
  return result;
}

async function statusOf(reference, amountPaise = null) {
  const { status, json, requestId } = await call('GET', paths.status(reference));
  // Only Hubble's own "no such order" counts; a bare 404 (wrong base URL, a gateway) is unknown.
  if (status === 404 && (json?.code || json?.id)) return { status: 'not_found' };
  if (status >= 400 || !json) {
    logger.warn('hubble status check failed', { reference, status, errorId: json?.id ?? null, requestId });
    throw new ProviderUnavailable(`Hubble status answered ${status}.`);
  }
  return toResult(json, amountPaise);
}

export const status = ({ reference, amountPaise = null }) => statusOf(reference, amountPaise);

/** Tests only. */
export const __resetToken = () => {
  token = null;
};
