import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { ProviderUnavailable } from './providerError.js';

/**
 * One HTTP call to a delivery partner. Timeouts, network errors, 429, 5xx and
 * refused credentials (401, 403) become ProviderUnavailable (outcome unknown: ask again later); any other
 * answer is returned for the adapter to read.
 */
export async function partnerFetch(url, { method = 'GET', headers = {}, body, form } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.DELIVERY_PROVIDER_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : { 'content-type': 'application/json' }), ...headers },
      body: form ? new URLSearchParams(form).toString() : body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (error) {
    throw new ProviderUnavailable(error.name === 'AbortError' ? 'The partner did not answer in time.' : `The partner could not be reached: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  const json = await res.json().catch(() => null);
  // Our credentials were refused: nothing the shop or the customer did.
  if (res.status === 401 || res.status === 403) throw new ProviderUnavailable(`The partner refused our credentials (${res.status}).`);
  if (res.status >= 500 || res.status === 429) throw new ProviderUnavailable(`The partner answered ${res.status}.`);
  return { status: res.status, json };
}

/** Constant-time check of a hex HMAC-SHA256 signature over the raw body. */
export function hmacMatches(secret, rawBody, given) {
  if (!secret || !given) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody ?? '', 'utf8').digest('hex');
  const a = Buffer.from(String(given).toLowerCase());
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
