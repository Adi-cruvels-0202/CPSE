/**
 * External delivery partners behind one interface. CPSE's own riders are not
 * an adapter: they are allocated by the orchestrator (delivery.service.js).
 * Nothing outside this folder knows which partner implementation is in use.
 *
 *   quote({ reference, pickup, drop, distanceKm })
 *       -> { serviceable: true, pricePaise, etaMinutes } | { serviceable: false, reason }
 *   book({ reference, pickup, drop, distanceKm, parcel, contacts })
 *       -> { bookingRef, providerStatus, status }
 *       `reference` is our delivery request id. The partner must treat a
 *       repeat of it as the same booking. THROWS ProviderUnavailable when the
 *       outcome is unknown: the request then waits for reconciliation and is
 *       NEVER sent to another partner meanwhile (no double booking).
 *   cancel({ reference, bookingRef, reason }) -> { cancelled: boolean }
 *       With no bookingRef (an answer that never came) the partner is asked by reference.
 *   rebookSafe (optional, default true): false when the partner does not treat a
 *       repeated reference as the same booking; a lost answer is then only looked
 *       up, never booked again.
 *   status({ reference, bookingRef })
 *       -> { found: true, bookingRef, providerStatus, status, rider? } | { found: false }
 *   verifyWebhook({ rawBody, headers }) -> boolean
 *   parseWebhook(body) -> { eventId, reference, bookingRef, providerStatus, status, rider? }
 *
 * `status` is always one of our own: assigned, picked_up, in_transit,
 * delivered, cancelled, failed (or null for a status we do not act on).
 */

import { env } from '../../../config/env.js';
import { AppError } from '../../../lib/errors.js';
import { monitored } from '../../../lib/serviceHealth.js';
import { makeMockPartner } from './mock.partner.js';
import * as rapidoLive from './rapido.provider.js';
import * as uberLive from './uber.provider.js';

export { ProviderUnavailable } from './providerError.js';

export const EXTERNAL = ['rapido', 'uber_direct'];

const mocks = {
  rapido: makeMockPartner({ code: 'rapido', basePaise: 2500, perKmPaise: 900, speedKmph: 22, maxKm: 15 }),
  uber_direct: makeMockPartner({ code: 'uber_direct', basePaise: 3500, perKmPaise: 800, speedKmph: 25, maxKm: 20 }),
};
const live = { rapido: rapidoLive, uber_direct: uberLive };
/** Every call to a partner is counted, so admins hear when one keeps failing. */
const watched = (code, adapter) => monitored('delivery_partner', code, adapter, ['quote', 'book', 'cancel', 'status']);
const modeOf = (code) => (code === 'rapido' ? env.RAPIDO_MODE : env.UBER_DIRECT_MODE);

/** The adapter for `code`, or throws 503 when it cannot be used here. */
export function partner(code) {
  if (!EXTERNAL.includes(code)) throw new AppError(503, 'DELIVERY_PROVIDER_UNAVAILABLE', `Unknown delivery partner "${code}".`);
  if (modeOf(code) === 'live') {
    if (!live[code].configured()) throw new AppError(503, 'DELIVERY_PROVIDER_UNAVAILABLE', `${code} is not configured yet.`);
    return watched(code, live[code]);
  }
  // Test couriers must never be booked for real parcels.
  if (env.NODE_ENV === 'production' && !env.DELIVERY_MOCK_ALLOWED) {
    throw new AppError(503, 'DELIVERY_PROVIDER_UNAVAILABLE', `${code} is not available yet.`);
  }
  return watched(code, mocks[code]);
}

/** Tests only. */
export const __mocks = mocks;
