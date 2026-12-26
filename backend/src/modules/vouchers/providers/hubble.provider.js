import { env } from '../../../config/env.js';
import { ProviderUnavailable } from './providerError.js';
import { AppError } from '../../../lib/errors.js';
import { logger } from '../../../lib/logger.js';

/**
 * Hubble gift vouchers.
 *
 * IMPORTANT: written before partner access. The request shapes, paths and
 * field names below are placeholders following the usual gift-card API
 * pattern (catalogue, order with a client reference, order status by
 * reference). Confirm each one against Hubble's partner documentation and
 * adjust `paths` and the `to*` mappers before turning VOUCHER_PROVIDER=hubble
 * on. Everything that depends on Hubble's exact contract is in this file.
 *
 * Safety rules this adapter must keep whatever Hubble's API looks like:
 *   - send our voucher order id as the client reference, so a retry is
 *     recognised as the same order;
 *   - answer 'failed' ONLY when Hubble says the order definitely failed;
 *   - throw ProviderUnavailable on timeouts, network errors, 5xx and anything
 *     unexpected, so the coins are held until reconciliation knows.
 */

const paths = {
  catalogue: '/v1/brands',
  order: '/v1/orders',
  status: (reference) => `/v1/orders/by-reference/${encodeURIComponent(reference)}`,
};

function configured() {
  if (!env.HUBBLE_BASE_URL || !env.HUBBLE_CLIENT_ID || !env.HUBBLE_CLIENT_SECRET) {
    throw new AppError(503, 'VOUCHER_PROVIDER_UNAVAILABLE', 'Hubble is not configured yet.');
  }
}

async function call(method, path, body) {
  configured();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.HUBBLE_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${env.HUBBLE_BASE_URL}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-client-id': env.HUBBLE_CLIENT_ID,
        'x-client-secret': env.HUBBLE_CLIENT_SECRET,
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
  if (res.status >= 500 || res.status === 429) throw new ProviderUnavailable(`Hubble answered ${res.status}.`);
  return { status: res.status, json };
}

const toPaise = (rupees) => Math.round(Number(rupees) * 100);

function toResult(json) {
  const state = String(json?.status ?? '').toLowerCase();
  if (['success', 'completed', 'issued'].includes(state) && json?.voucher?.code) {
    return {
      status: 'issued',
      providerOrderRef: String(json.id ?? json.orderId ?? ''),
      code: String(json.voucher.code),
      pin: json.voucher.pin ? String(json.voucher.pin) : null,
      validUntil: json.voucher.validTill ?? json.voucher.expiry ?? null,
    };
  }
  if (['failed', 'cancelled', 'rejected'].includes(state)) return { status: 'failed', reason: json?.message ?? 'Hubble could not issue this voucher.' };
  return { status: 'pending' };
}

export async function catalogue() {
  const { status, json } = await call('GET', paths.catalogue);
  if (status !== 200 || !Array.isArray(json?.brands ?? json)) throw new AppError(502, 'VOUCHER_PROVIDER_ERROR', 'Hubble returned an unexpected catalogue.');
  return (json.brands ?? json).map((b) => ({
    providerBrandId: String(b.id),
    name: b.name,
    category: b.category ?? null,
    description: b.description ?? null,
    terms: b.terms ?? null,
    logoUrl: b.logo ?? b.logoUrl ?? null,
    denominationsPaise: (b.denominations ?? []).map(toPaise).filter((p) => Number.isInteger(p) && p > 0),
  })).filter((b) => b.denominationsPaise.length > 0);
}

export async function issue({ reference, providerBrandId, amountPaise, customer }) {
  const { status, json } = await call('POST', paths.order, {
    referenceId: reference,
    brandId: providerBrandId,
    amount: amountPaise / 100,
    // Only what Hubble needs to deliver the voucher, never more.
    customer: { name: customer?.name ?? undefined, email: customer?.email ?? undefined },
  });
  if (status === 409) return statusOf(reference); // already placed under this reference
  if (status >= 400) {
    logger.warn('hubble refused a voucher order', { reference, status });
    return { status: 'failed', reason: json?.message ?? `Hubble refused the order (${status}).`, providerFault: status === 401 || status === 403 };
  }
  const result = toResult(json);
  if (result.status === 'pending') {
    throw new ProviderUnavailable('Hubble is still processing the voucher.');
  }
  return result;
}

async function statusOf(reference) {
  const { status, json } = await call('GET', paths.status(reference));
  if (status === 404) return { status: 'not_found' };
  if (status >= 400) {
    throw new ProviderUnavailable(`Hubble status answered ${status}.`);
  }
  return toResult(json);
}

export const status = ({ reference }) => statusOf(reference);
