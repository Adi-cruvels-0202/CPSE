import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { ProviderUnavailable } from './providerError.js';

/**
 * A stand-in for Hubble until partner access arrives. Behaves like a real
 * provider where it matters: idempotent by our reference, a definite
 * 'failed' answer, and a 'timeout' mode where the voucher IS issued but the
 * answer is lost (ProviderUnavailable), so reconciliation must find it.
 *
 * Codes are clearly fake (prefix TEST-) and derived from the reference, so a
 * restart reproduces the same code for the same order.
 */

const issued = new Map();
let modeOverride = null;

/** Tests only: change how the mock answers without touching env. */
export function __setMode(mode) {
  modeOverride = mode;
}
export function __reset() {
  issued.clear();
  modeOverride = null;
}

const mode = () => modeOverride ?? env.VOUCHER_MOCK_MODE;

const BRANDS = [
  { providerBrandId: 'mock-amazon-pay', name: 'Amazon Pay', category: 'Shopping', denominationsPaise: [10000, 25000, 50000, 100000] },
  { providerBrandId: 'mock-swiggy', name: 'Swiggy', category: 'Food', denominationsPaise: [10000, 20000, 50000] },
  { providerBrandId: 'mock-bookmyshow', name: 'BookMyShow', category: 'Entertainment', denominationsPaise: [25000, 50000] },
  { providerBrandId: 'mock-myntra', name: 'Myntra', category: 'Fashion', denominationsPaise: [50000, 100000] },
];

export async function catalogue() {
  return BRANDS.map((brand) => ({
    ...brand,
    description: `${brand.name} gift voucher (test brand from the mock provider).`,
    terms: 'Test voucher. Not redeemable anywhere. Valid for 12 months from issue.',
    logoUrl: null,
  }));
}

function voucherFor(reference) {
  const digest = crypto.createHash('sha256').update(`mock-voucher:${reference}`).digest('hex').toUpperCase();
  const validUntil = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
  return {
    status: 'issued',
    providerOrderRef: `MOCK-${digest.slice(0, 10)}`,
    code: `TEST-${digest.slice(10, 14)}-${digest.slice(14, 18)}-${digest.slice(18, 22)}`,
    pin: digest.replace(/[^0-9]/g, '').padEnd(6, '7').slice(0, 6),
    validUntil,
  };
}

export async function issue({ reference, providerBrandId, amountPaise }) {
  // Same reference, same answer — never a second voucher.
  if (issued.has(reference)) return issued.get(reference);
  if (!BRANDS.some((b) => b.providerBrandId === providerBrandId && b.denominationsPaise.includes(amountPaise))) {
    return { status: 'failed', reason: 'The provider does not offer this brand or amount.' };
  }
  if (mode() === 'fail') return { status: 'failed', reason: 'The provider declined this voucher (mock).' };
  const result = voucherFor(reference);
  issued.set(reference, result);
  if (mode() === 'timeout') {
    throw new ProviderUnavailable('The provider did not answer in time (mock).');
  }
  return result;
}

export async function status({ reference }) {
  return issued.get(reference) ?? { status: 'not_found' };
}
