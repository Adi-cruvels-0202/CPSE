/**
 * The voucher provider abstraction. Every provider implements the same three
 * functions, and nothing outside this folder knows which one a brand uses.
 * Adding a provider means one more module here; no voucher code changes.
 *
 *   catalogue()              -> [{ providerBrandId, name, category, description, terms, logoUrl, denominationsPaise }]
 *       The brands and face values the provider can issue.
 *
 *   issue({ reference, providerBrandId, amountPaise, customer })
 *       -> { status: 'issued', providerOrderRef, code, pin, validUntil }
 *        | { status: 'failed', reason, providerFault? }  (providerFault: our account or their system, not this order)
 *       `reference` is our voucher order id. The provider must treat a repeat
 *       of the same reference as the same order (never issue twice).
 *       THROWS ProviderUnavailable when the outcome is unknown (timeout,
 *       network, 5xx): the caller then must NOT return the coins, because
 *       the voucher may have been issued; reconciliation finds out.
 *
 *   status({ reference, amountPaise })   (amountPaise: the face value ordered, to check what was issued)
 *       -> the issue() result shape, or { status: 'pending' } | { status: 'not_found' }
 */

import { env } from '../../../config/env.js';
import { AppError } from '../../../lib/errors.js';
import { monitored } from '../../../lib/serviceHealth.js';
import * as mock from './mock.provider.js';
import * as hubble from './hubble.provider.js';

export { ProviderUnavailable } from './providerError.js';

const providers = { mock, hubble };

export function voucherProvider(name = env.VOUCHER_PROVIDER) {
  const provider = providers[name];
  if (!provider) throw new AppError(503, 'VOUCHER_PROVIDER_UNAVAILABLE', `Voucher provider "${name}" is not set up.`);
  // Test codes must never be handed out for real coins.
  if (name === 'mock' && env.NODE_ENV === 'production' && !env.VOUCHER_MOCK_ALLOWED) {
    throw new AppError(503, 'VOUCHER_PROVIDER_UNAVAILABLE', 'Vouchers are not available yet.');
  }
  if (name === 'hubble' && !(env.HUBBLE_BASE_URL && env.HUBBLE_CLIENT_ID && env.HUBBLE_CLIENT_SECRET)) {
    throw new AppError(503, 'VOUCHER_PROVIDER_UNAVAILABLE', 'Hubble is not configured yet.');
  }
  // Every call is counted, so admins hear when the provider keeps failing.
  return monitored('voucher_provider', name, provider, ['catalogue', 'issue', 'status']);
}

export const defaultProviderName = () => env.VOUCHER_PROVIDER;
