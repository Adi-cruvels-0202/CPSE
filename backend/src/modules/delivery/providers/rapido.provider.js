import { env } from '../../../config/env.js';
import { ProviderUnavailable } from './providerError.js';
import { partnerFetch, hmacMatches } from './http.js';

/**
 * Rapido business delivery — LIVE adapter.
 *
 * IMPORTANT: Rapido's partner API is not public. Paths, field names, status
 * values and the webhook signature header below are PLACEHOLDERS following
 * the usual courier-API pattern. Confirm every one against the documents
 * Rapido shares at onboarding, then set RAPIDO_MODE=live. Until then the mock
 * partner (mock.partner.js) stands in. Everything Rapido-specific is here.
 *
 * Rules this adapter must keep whatever the real API looks like:
 *   - send our delivery request id as the client reference (idempotent booking);
 *   - report 'not serviceable' only on a definite answer;
 *   - throw ProviderUnavailable on timeouts, network errors, 429 and 5xx.
 */

const STATUS = {
  ALLOTTED: 'assigned',
  ACCEPTED: 'assigned',
  ARRIVED: null,
  PICKED_UP: 'picked_up',
  STARTED: 'in_transit',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
};

export const configured = () => Boolean(env.RAPIDO_BASE_URL && env.RAPIDO_API_KEY);
const call = (path, options) =>
  partnerFetch(`${env.RAPIDO_BASE_URL}${path}`, { ...options, headers: { authorization: `Bearer ${env.RAPIDO_API_KEY}` } });
const point = (p) => ({ lat: Number(p.lat), lng: Number(p.lng), address: p.address ?? undefined });

export async function quote({ reference, pickup, drop }) {
  const { status, json } = await call('/v1/delivery/quote', { method: 'POST', body: { clientReference: reference, pickup: point(pickup), drop: point(drop) } });
  if (status !== 200) return { serviceable: false, reason: json?.message ?? `Rapido could not quote (${status}).` };
  if (json?.serviceable === false) return { serviceable: false, reason: json?.reason ?? 'Not serviceable.' };
  return { serviceable: true, pricePaise: Math.round(Number(json.price) * 100), etaMinutes: Number(json.etaMinutes) };
}

export async function book({ reference, pickup, drop, parcel, contacts }) {
  const { status, json } = await call('/v1/delivery/orders', {
    method: 'POST',
    body: { clientReference: reference, pickup: { ...point(pickup), contact: contacts.pickup }, drop: { ...point(drop), contact: contacts.drop }, parcel },
  });
  if (status === 409) return statusOf({ reference });
  if (status >= 400 || !json?.orderId) throw new ProviderUnavailable(`Rapido did not confirm the booking (${status}).`);
  return { bookingRef: String(json.orderId), providerStatus: json.status ?? 'ALLOTTED', status: STATUS[json.status] ?? 'assigned' };
}

export async function cancel({ bookingRef, reason }) {
  const { status } = await call(`/v1/delivery/orders/${encodeURIComponent(bookingRef)}/cancel`, { method: 'POST', body: { reason } });
  return { cancelled: status < 400 };
}

async function statusOf({ reference }) {
  const { status, json } = await call(`/v1/delivery/orders/by-reference/${encodeURIComponent(reference)}`);
  if (status === 404) return { found: false };
  if (status >= 400) throw new ProviderUnavailable(`Rapido status answered ${status}.`);
  return {
    found: true, bookingRef: String(json.orderId), providerStatus: json.status, status: STATUS[json.status] ?? null,
    rider: json.captain ? { name: json.captain.name, phone: json.captain.phone } : null,
  };
}
export const status = statusOf;

export const verifyWebhook = ({ rawBody, headers }) => hmacMatches(env.RAPIDO_WEBHOOK_SECRET, rawBody, headers['x-rapido-signature']);

export const parseWebhook = (body) => ({
  eventId: String(body?.eventId ?? body?.id ?? ''),
  reference: body?.clientReference ?? null,
  bookingRef: body?.orderId ? String(body.orderId) : null,
  providerStatus: body?.status ?? null,
  status: STATUS[body?.status] ?? null,
  rider: body?.captain ? { name: body.captain.name, phone: body.captain.phone } : null,
});
