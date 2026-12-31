import { env } from '../../../config/env.js';

/**
 * Pretend payouts: no money moves, and only test balances are ever used
 * (live() is false). A payout is accepted, then "paid" the next time it is
 * asked about, the shape a real one has. PAYOUT_MOCK_MODE=fail declines them.
 */

export const NAME = 'mock';
export const live = () => false;
export const debitRef = () => null;

export async function createAccount({ reference }) {
  return { contactRef: `mock_cont_${reference}`, fundAccountRef: `mock_fa_${reference}` };
}

export async function send({ reference }) {
  if (env.PAYOUT_MOCK_MODE === 'fail') {
    return { status: 'failed', providerStatus: 'failed', providerRef: `mock_pout_${reference}`, utr: null, reason: 'Test payout declined (PAYOUT_MOCK_MODE=fail).' };
  }
  return { status: 'processing', providerStatus: 'processing', providerRef: `mock_pout_${reference}`, utr: null, reason: null };
}

export async function fetch({ reference }) {
  return { status: 'paid', providerStatus: 'processed', providerRef: `mock_pout_${reference}`, utr: `TEST${reference.slice(0, 8).toUpperCase()}`, reason: null };
}
