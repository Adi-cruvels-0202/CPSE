import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { ProviderUnavailable } from './providerError.js';

/**
 * A stand-in for Rapido / Uber Direct until partner access. Behaves like a
 * real partner where it matters: deterministic quotes from distance, a
 * booking that is idempotent by our reference, a 'timeout' mode where the
 * booking IS made but the answer is lost (so reconciliation must find it),
 * and signed webhooks (HMAC-SHA256 of the raw body, header x-cpse-signature)
 * to move a booking along.
 */

const STATUS = {
  ALLOTTED: 'assigned',
  ARRIVED_AT_PICKUP: null,
  PICKED_UP: 'picked_up',
  IN_TRANSIT: 'in_transit',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
};

export const sign = (rawBody) => crypto.createHmac('sha256', env.DELIVERY_WEBHOOK_SECRET).update(rawBody, 'utf8').digest('hex');

export function makeMockPartner({ code, basePaise, perKmPaise, speedKmph, maxKm }) {
  const bookings = new Map(); // reference -> booking
  let mode = 'normal'; // normal | unserviceable | timeout | down

  const toResult = (b) => ({ found: true, bookingRef: b.bookingRef, providerStatus: b.providerStatus, status: STATUS[b.providerStatus] ?? null, rider: b.rider });

  return {
    code,
    __setMode: (m) => { mode = m; },
    __reset: () => { bookings.clear(); mode = 'normal'; },
    __booking: (reference) => bookings.get(reference) ?? null,

    async quote({ distanceKm }) {
      if (mode === 'down') throw new ProviderUnavailable(`${code} did not answer (mock).`);
      if (mode === 'unserviceable') return { serviceable: false, reason: `${code} has no couriers nearby (mock).` };
      const km = distanceKm ?? 3;
      if (km > maxKm) return { serviceable: false, reason: `Beyond ${maxKm} km.` };
      return { serviceable: true, pricePaise: Math.round(basePaise + perKmPaise * km), etaMinutes: Math.ceil(8 + (km / speedKmph) * 60) };
    },

    async book({ reference }) {
      if (mode === 'down') throw new ProviderUnavailable(`${code} did not answer (mock).`);
      const existing = bookings.get(reference);
      if (existing) return toResult(existing);
      const booking = {
        bookingRef: `${code.toUpperCase()}-${crypto.createHash('sha256').update(reference).digest('hex').slice(0, 10).toUpperCase()}`,
        providerStatus: 'ALLOTTED',
        rider: { name: code === 'rapido' ? 'Rapido Captain (test)' : 'Uber Courier (test)', phone: '9000000000' },
      };
      bookings.set(reference, booking);
      if (mode === 'timeout') throw new ProviderUnavailable(`${code} booking answer lost (mock).`);
      return toResult(booking);
    },

    async cancel({ reference }) {
      if (mode === 'down') throw new ProviderUnavailable(`${code} did not answer (mock).`);
      const b = bookings.get(reference);
      if (!b) return { cancelled: true };
      if (['PICKED_UP', 'IN_TRANSIT', 'DELIVERED'].includes(b.providerStatus)) return { cancelled: false };
      b.providerStatus = 'CANCELLED';
      return { cancelled: true };
    },

    async status({ reference }) {
      if (mode === 'down') throw new ProviderUnavailable(`${code} did not answer (mock).`);
      const b = bookings.get(reference);
      return b ? toResult(b) : { found: false };
    },

    verifyWebhook({ rawBody, headers }) {
      const given = String(headers['x-cpse-signature'] ?? '');
      const expected = sign(rawBody ?? '');
      return given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    },

    /** Body: { eventId, reference, status: ALLOTTED|PICKED_UP|IN_TRANSIT|DELIVERED|CANCELLED|FAILED, rider? } */
    parseWebhook(body) {
      const b = bookings.get(body?.reference);
      if (b && body?.status) b.providerStatus = body.status;
      return {
        eventId: String(body?.eventId ?? ''),
        reference: body?.reference ?? null,
        bookingRef: b?.bookingRef ?? body?.bookingRef ?? null,
        providerStatus: body?.status ?? null,
        status: STATUS[body?.status] ?? null,
        rider: body?.rider ?? b?.rider ?? null,
      };
    },
  };
}
