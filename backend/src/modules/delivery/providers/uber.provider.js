import { env } from '../../../config/env.js';
import { logger } from '../../../lib/logger.js';
import { ProviderUnavailable } from './providerError.js';
import { partnerFetch, hmacMatches } from './http.js';

/**
 * Uber Direct — LIVE adapter (https://developer.uber.com/docs/deliveries).
 *
 *   - OAuth client credentials at auth.uber.com, scope eats.deliveries. A token
 *     lasts 30 days and the grant allows 100 calls an hour, so it is cached.
 *   - POST /v1/customers/{customer_id}/delivery_quotes, then /deliveries with
 *     the quote's id (`quote_id`). Our delivery request id goes in `external_id`.
 *   - Addresses are JSON-encoded strings. Money is in the currency's minor unit,
 *     so an INR fee is already paise; any other currency is refused.
 *   - Webhooks: HMAC-SHA256 (hex) of the raw body in x-uber-signature, keyed by
 *     the webhook's signing key (UBER_DIRECT_WEBHOOK_SECRET). Without the key
 *     every webhook is refused and statuses arrive by polling only.
 *
 * Not confirmed from the docs we could read (the endpoint reference did not
 * load): manifest item `size`, and the list endpoint used to find a booking
 * whose answer was lost. Check both in the sandbox before real parcels.
 */

const BASE = 'https://api.uber.com/v1/customers';

// Uber's statuses → ours (null: nothing for us to act on yet).
const STATUS = {
  pending: null, // accepted, no courier yet
  pickup: 'assigned', // a courier is on the way to the shop
  pickup_complete: 'picked_up',
  dropoff: 'in_transit',
  delivered: 'delivered',
  canceled: 'cancelled',
  returned: 'failed', // cancelled and sent back to the shop
};
const mapStatus = (s) => (s && Object.hasOwn(STATUS, s) ? STATUS[s] : null);

// Uber has not confirmed that a repeated external_id is the same delivery, so a
// booking whose answer was lost is only looked up, never sent again.
export const rebookSafe = false;

export const configured = () => Boolean(env.UBER_DIRECT_CUSTOMER_ID && env.UBER_DIRECT_CLIENT_ID && env.UBER_DIRECT_CLIENT_SECRET);

let token = null; // { value, expiresAt }
async function accessToken({ fresh = false } = {}) {
  if (!fresh && token && token.expiresAt > Date.now() + 60_000) return token.value;
  const { status, json } = await partnerFetch('https://auth.uber.com/oauth/v2/token', {
    method: 'POST',
    form: { client_id: env.UBER_DIRECT_CLIENT_ID, client_secret: env.UBER_DIRECT_CLIENT_SECRET, grant_type: 'client_credentials', scope: 'eats.deliveries' },
  });
  if (status !== 200 || !json?.access_token) throw new ProviderUnavailable(`Uber sign-in failed (${status}).`);
  token = { value: json.access_token, expiresAt: Date.now() + Number(json.expires_in ?? 3600) * 1000 };
  return token.value;
}

async function call(path, options = {}) {
  const url = `${BASE}/${encodeURIComponent(env.UBER_DIRECT_CUSTOMER_ID)}${path}`;
  try {
    return await partnerFetch(url, { ...options, headers: { authorization: `Bearer ${await accessToken()}` } });
  } catch (error) {
    // A revoked or expired token: sign in again once. A 401 means nothing was done.
    if (!(error instanceof ProviderUnavailable) || !/\(401\)/.test(error.message)) throw error;
    return partnerFetch(url, { ...options, headers: { authorization: `Bearer ${await accessToken({ fresh: true })}` } });
  }
}

/** Uber wants an address as a JSON-encoded string. */
function addressOf(p) {
  const place = p.place;
  const lines = place?.lines?.length ? place.lines : [p.address || 'See map pin'];
  return JSON.stringify({
    street_address: lines.slice(0, 2),
    city: place?.city ?? '',
    state: place?.state ?? '',
    zip_code: place?.postalCode ?? '',
    country: place?.country || 'IN',
  });
}

/** E.164 for Indian numbers stored as 10 digits; anything else is sent as given. */
function phoneOf(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return phone ? String(phone) : undefined;
}

const coords = ({ pickup, drop }) => ({
  pickup_latitude: Number(pickup.lat), pickup_longitude: Number(pickup.lng),
  dropoff_latitude: Number(drop.lat), dropoff_longitude: Number(drop.lng),
});

const reasonOf = (json, fallback) => json?.message ?? json?.code ?? fallback;

export async function quote({ pickup, drop }) {
  const { status, json } = await call('/delivery_quotes', {
    method: 'POST',
    body: { pickup_address: addressOf(pickup), dropoff_address: addressOf(drop), ...coords({ pickup, drop }) },
  });
  if (status !== 200 || !json?.id) return { serviceable: false, reason: reasonOf(json, `Uber could not quote (${status}).`) };
  // A fee in another currency is not paise: never compare it with our prices.
  if (String(json.currency ?? '').toLowerCase() !== 'inr' || !Number.isInteger(Number(json.fee))) {
    logger.warn('uber quoted in an unexpected currency or amount', { currency: json.currency, fee: json.fee });
    return { serviceable: false, reason: 'Uber quoted in an unexpected currency.' };
  }
  return { serviceable: true, quoteRef: String(json.id), pricePaise: Number(json.fee), etaMinutes: Number(json.duration ?? 30) };
}

export async function book({ reference, pickup, drop, parcel, contacts, quoteRef, maxCostPaise }) {
  // A re-book (after a lost answer) has no quote of Uber's; quotes also expire, so get one now,
  // and hold it to the admin's cost limit like the first one.
  let quoteId = quoteRef;
  let quotedPaise = null;
  if (!quoteId) {
    const fresh = await quote({ pickup, drop });
    if (!fresh.serviceable) throw new Error(fresh.reason);
    if (maxCostPaise && fresh.pricePaise > maxCostPaise) throw new Error('Uber now costs more than the cost limit.');
    quoteId = fresh.quoteRef;
    quotedPaise = fresh.pricePaise;
  }
  const { status, json } = await call('/deliveries', {
    method: 'POST',
    body: {
      quote_id: quoteId,
      external_id: reference,
      pickup_name: contacts.pickup.name, pickup_phone_number: phoneOf(contacts.pickup.phone), pickup_address: addressOf(pickup),
      dropoff_name: contacts.drop.name, dropoff_phone_number: phoneOf(contacts.drop.phone), dropoff_address: addressOf(drop),
      ...coords({ pickup, drop }),
      manifest_items: [{ name: parcel.description || 'Parcel', quantity: 1, size: 'small' }],
    },
  });
  // Only a validation refusal means nothing was booked; any other 4xx (408, 409…) leaves it unknown.
  if (status === 400 || status === 422) throw new Error(reasonOf(json, `Uber refused the booking (${status}).`));
  if (status >= 400 || !json?.id) throw new ProviderUnavailable(`Uber answered ${status} without a booking id.`);
  const fee = String(json.currency ?? '').toLowerCase() === 'inr' && Number.isInteger(Number(json.fee)) ? Number(json.fee) : quotedPaise;
  return { bookingRef: String(json.id), providerStatus: json.status ?? null, status: mapStatus(json.status), pricePaise: fee ?? undefined };
}

export async function cancel({ reference, bookingRef }) {
  let id = bookingRef;
  if (!id) {
    // The booking's answer never reached us: it may exist at Uber all the same.
    const known = await findByReference(reference); // throws when Uber cannot be asked
    if (!known.found) return { cancelled: true };
    if (['cancelled', 'failed'].includes(known.status)) return { cancelled: true };
    id = known.bookingRef;
  }
  const { status } = await call(`/deliveries/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} });
  return { cancelled: status < 400 };
}

const riderOf = (d) => (d?.courier ? { name: d.courier.name ?? null, phone: d.courier.phone_number ?? null } : null);
const found = (d) => ({ found: true, bookingRef: String(d.id), providerStatus: d.status ?? null, status: mapStatus(d.status), rider: riderOf(d) });

/**
 * A booking whose answer was lost has no Uber id. Uber has no lookup by
 * external_id, so recent deliveries are searched for ours. If that cannot be
 * done, throw: the request is then held, never booked a second time.
 */
async function findByReference(reference) {
  for (let offset = 0; offset < 200; offset += 50) {
    const { status, json } = await call(`/deliveries?limit=50&offset=${offset}`);
    if (status !== 200 || !Array.isArray(json?.data)) throw new ProviderUnavailable(`Uber could not list deliveries (${status}).`);
    const match = json.data.find((d) => d?.external_id === reference);
    if (match) return found(match);
    if (json.data.length < 50 || !json.next_href) break;
  }
  return { found: false };
}

export async function status({ reference, bookingRef }) {
  if (!bookingRef) return findByReference(reference);
  const { status: code, json } = await call(`/deliveries/${encodeURIComponent(bookingRef)}`);
  if (code === 404) return { found: false };
  if (code >= 400 || !json?.id) throw new ProviderUnavailable(`Uber status answered ${code}.`);
  return found(json);
}

export const verifyWebhook = ({ rawBody, headers }) =>
  hmacMatches(env.UBER_DIRECT_WEBHOOK_SECRET, rawBody, headers['x-uber-signature'] ?? headers['x-postmates-signature']);

export const parseWebhook = (body) => {
  const s = body?.status ?? body?.data?.status ?? null;
  return {
    eventId: String(body?.id ?? body?.event_id ?? ''),
    reference: body?.data?.external_id ?? null,
    bookingRef: body?.delivery_id ? String(body.delivery_id) : body?.data?.id ? String(body.data.id) : null,
    providerStatus: s,
    status: mapStatus(s),
    rider: riderOf(body?.data),
  };
};

/** Tests only. */
export const __resetToken = () => {
  token = null;
};
