import { env } from '../../../config/env.js';
import { ProviderUnavailable } from './providerError.js';
import { partnerFetch, hmacMatches } from './http.js';

/**
 * Uber Direct — LIVE adapter.
 *
 * Written from Uber Direct's published API shape (OAuth client credentials;
 * delivery_quotes, deliveries, cancel; webhooks signed with HMAC-SHA256 in
 * x-uber-signature). Confirm the details against the current docs and the
 * account Uber approves (city availability, aggregator model) before setting
 * UBER_DIRECT_MODE=live. Until then the mock partner stands in.
 *
 * Rules: our delivery request id goes in `external_id` (idempotent booking);
 * timeouts / 429 / 5xx throw ProviderUnavailable.
 */

const BASE = 'https://api.uber.com/v1/customers';
const STATUS = {
  pending: 'assigned',
  pickup: 'assigned',
  pickup_complete: 'picked_up',
  dropoff: 'in_transit',
  delivered: 'delivered',
  canceled: 'cancelled',
  returned: 'failed',
};

export const configured = () => Boolean(env.UBER_DIRECT_CUSTOMER_ID && env.UBER_DIRECT_CLIENT_ID && env.UBER_DIRECT_CLIENT_SECRET);

let token = null; // { value, expiresAt }
async function accessToken() {
  if (token && token.expiresAt > Date.now() + 60_000) return token.value;
  const { status, json } = await partnerFetch('https://auth.uber.com/oauth/v2/token', {
    method: 'POST',
    form: { client_id: env.UBER_DIRECT_CLIENT_ID, client_secret: env.UBER_DIRECT_CLIENT_SECRET, grant_type: 'client_credentials', scope: 'eats.deliveries' },
  });
  if (status !== 200 || !json?.access_token) throw new ProviderUnavailable(`Uber sign-in failed (${status}).`);
  token = { value: json.access_token, expiresAt: Date.now() + Number(json.expires_in ?? 3600) * 1000 };
  return token.value;
}

async function call(path, options = {}) {
  const auth = await accessToken();
  return partnerFetch(`${BASE}/${env.UBER_DIRECT_CUSTOMER_ID}${path}`, { ...options, headers: { authorization: `Bearer ${auth}` } });
}

const addr = (p) => JSON.stringify({ street_address: [p.address ?? 'See coordinates'], city: p.city ?? '', country: 'IN' });

export async function quote({ pickup, drop }) {
  const { status, json } = await call('/delivery_quotes', {
    method: 'POST',
    body: {
      pickup_address: addr(pickup), dropoff_address: addr(drop),
      pickup_latitude: Number(pickup.lat), pickup_longitude: Number(pickup.lng),
      dropoff_latitude: Number(drop.lat), dropoff_longitude: Number(drop.lng),
    },
  });
  if (status !== 200) return { serviceable: false, reason: json?.message ?? `Uber could not quote (${status}).` };
  return { serviceable: true, pricePaise: Number(json.fee), etaMinutes: Number(json.duration ?? 30) };
}

export async function book({ reference, pickup, drop, parcel, contacts }) {
  const { status, json } = await call('/deliveries', {
    method: 'POST',
    body: {
      external_id: reference,
      pickup_name: contacts.pickup.name, pickup_phone_number: contacts.pickup.phone, pickup_address: addr(pickup),
      pickup_latitude: Number(pickup.lat), pickup_longitude: Number(pickup.lng),
      dropoff_name: contacts.drop.name, dropoff_phone_number: contacts.drop.phone, dropoff_address: addr(drop),
      dropoff_latitude: Number(drop.lat), dropoff_longitude: Number(drop.lng),
      manifest_items: [{ name: parcel.description, quantity: 1, size: 'small' }],
    },
  });
  if (status >= 400 || !json?.id) throw new ProviderUnavailable(`Uber did not confirm the booking (${status}).`);
  return { bookingRef: String(json.id), providerStatus: json.status, status: STATUS[json.status] ?? 'assigned' };
}

export async function cancel({ bookingRef }) {
  const { status } = await call(`/deliveries/${encodeURIComponent(bookingRef)}/cancel`, { method: 'POST', body: {} });
  return { cancelled: status < 400 };
}

export async function status({ bookingRef }) {
  // Uber looks deliveries up by its own id; without one the booking never
  // reached Uber (a lost answer is retried with the same external_id).
  if (!bookingRef) return { found: false };
  const { status: code, json } = await call(`/deliveries/${encodeURIComponent(bookingRef)}`);
  if (code === 404) return { found: false };
  if (code >= 400) throw new ProviderUnavailable(`Uber status answered ${code}.`);
  return {
    found: true, bookingRef: String(json.id), providerStatus: json.status, status: STATUS[json.status] ?? null,
    rider: json.courier ? { name: json.courier.name, phone: json.courier.phone_number } : null,
  };
}

export const verifyWebhook = ({ rawBody, headers }) => hmacMatches(env.UBER_DIRECT_WEBHOOK_SECRET, rawBody, headers['x-uber-signature'] ?? headers['x-postmates-signature']);

export const parseWebhook = (body) => ({
  eventId: String(body?.id ?? body?.event_id ?? ''),
  reference: body?.data?.external_id ?? null,
  bookingRef: body?.delivery_id ? String(body.delivery_id) : body?.data?.id ? String(body.data.id) : null,
  providerStatus: body?.status ?? body?.data?.status ?? null,
  status: STATUS[body?.status ?? body?.data?.status] ?? null,
  rider: body?.data?.courier ? { name: body.data.courier.name, phone: body.data.courier.phone_number } : null,
});
