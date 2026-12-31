/**
 * The payment abstraction — checklist 7.1, decision D7. Functions may be async.
 *
 * Every provider implements the same four functions, and nothing outside this
 * folder knows which one is configured. Swapping the mock for Razorpay or
 * Stripe means writing one more module and changing PAYMENT_PROVIDER; no
 * order, cart or checkout code changes.
 *
 *   initiate(context)      -> { providerRef, clientPayload, status }
 *       Opens an attempt with the gateway and returns what the browser needs
 *       to continue. Never marks anything paid.
 *
 *   verify(context)        -> { status, providerRef, failureReason?, raw }
 *       The client-side confirmation path: the browser comes back from the
 *       gateway and we ask the provider what really happened. The ANSWER is
 *       the provider's, never the client's (checklist 7.13).
 *
 *   handleWebhook(context) -> { providerRef, status, amountPaise?, failureReason?, raw }
 *       The server-to-server path. Must verify the signature itself and throw
 *       if it does not match.
 *
 *   modeOf(payment)        -> true (real money) | false (test) | null (unknown)
 *       Optional. Asked before a shop is paid for an order (migration 0070).
 *
 *   methods()              -> [{ code, label, description, requiresOnlineFlow }]
 *       What the platform can offer (checklist 7.3).
 */

import { env } from '../../config/env.js';
import { conflict, internal } from '../../lib/errors.js';
import * as mockProvider from './mock.provider.js';
import * as razorpayProvider from './razorpay.provider.js';

const providers = { mock: mockProvider, razorpay: razorpayProvider };

export function paymentProvider(name = env.PAYMENT_PROVIDER) {
  const provider = providers[name];
  // A misconfigured provider must fail loudly rather than silently falling
  // back to the mock and accepting money that was never taken.
  if (!provider) throw internal(`Payment provider "${name}" is not configured.`);
  return provider;
}

/**
 * The provider for a payment a customer is about to make or confirm. Once a
 * real gateway is on, a payment opened on the mock can no longer be confirmed:
 * the mock would say "paid" for money nobody sent.
 */
export function providerForPaying(name) {
  if (name === 'mock' && env.PAYMENT_PROVIDER !== 'mock') {
    throw conflict('This payment was started before our payment partner changed. Please place the order again.');
  }
  return paymentProvider(name);
}

/** Checklist 7.3. The platform's methods, independent of any one provider. */
export function paymentMethods() {
  return paymentProvider().methods();
}
