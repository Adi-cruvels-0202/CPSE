/**
 * The payout provider abstraction: sending a shop its money. Every provider
 * implements the same functions; nothing outside this folder knows which one
 * is used.
 *
 *   live()  -> boolean. Real money (true) or test money (false). Rows of the
 *       two kinds never mix.
 *
 *   createAccount({ reference, kind: 'bank'|'upi', holderName, accountNumber, ifsc, vpa })
 *       -> { contactRef, fundAccountRef } | { refused: reason }
 *       Registers where to pay. The account number goes no further than this call.
 *
 *   debitRef() -> which of our accounts pays, kept on the payout; or null.
 *
 *   send({ reference, amountPaise, kind, fundAccountRef, debitRef, retry })
 *       -> { status, providerStatus, providerRef, utr, reason }
 *       `reference` is our payout id. The same reference must never move money
 *       twice. With `retry` an earlier try may have arrived, so a refusal proves
 *       nothing and must not be reported as failed. THROWS PayoutUnavailable when the outcome is unknown.
 *
 *   fetch({ reference, providerRef, debitRef }) -> the send() shape, or null when the
 *       provider has no such payout. THROWS PayoutUnavailable.
 *
 *   status: 'processing' | 'paid' | 'failed' | 'reversed'
 */
import { env } from '../../../config/env.js';
import { AppError } from '../../../lib/errors.js';
import * as mock from './mock.provider.js';
import * as razorpayx from './razorpayx.provider.js';

export { PayoutUnavailable } from './providerError.js';

const providers = { mock, razorpayx };

export function payoutProvider(name = env.PAYOUT_PROVIDER) {
  const provider = providers[name];
  if (!provider) throw new AppError(503, 'PAYOUT_PROVIDER_UNAVAILABLE', `Payout provider "${name}" is not set up.`);
  return provider;
}
