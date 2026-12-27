import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from '../src/config/env.js';
import * as hubble from '../src/modules/vouchers/providers/hubble.provider.js';
import * as uber from '../src/modules/delivery/providers/uber.provider.js';
import { ProviderUnavailable } from '../src/modules/vouchers/providers/providerError.js';
import { ProviderUnavailable as DeliveryUnavailable } from '../src/modules/delivery/providers/providerError.js';

/**
 * The live Hubble and Uber Direct adapters against the request and response
 * shapes in the partners' published docs (docs.myhubble.money/api,
 * developer.uber.com/docs/deliveries). No network: fetch answers from a table.
 */

let calls;
let routes;
function fakeServer(table) {
  routes = table;
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method ?? 'GET'} ${u.pathname}`;
    const body = init.body && String(init.headers?.['content-type']).includes('json') ? JSON.parse(init.body) : init.body;
    calls.push({ key, url: String(url), headers: init.headers ?? {}, body });
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    const answer = typeof handler === 'function' ? handler({ body, headers: init.headers ?? {}, url: u }) : handler;
    if (answer instanceof Error) throw answer;
    return new Response(answer.body === undefined ? '' : JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }));
}

const saved = {};
function setEnv(values) {
  for (const [k, v] of Object.entries(values)) {
    if (!(k in saved)) saved[k] = env[k];
    env[k] = v;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(saved)) env[k] = v;
  for (const k of Object.keys(saved)) delete saved[k];
});

// ── Hubble ──────────────────────────────────────────────────────────────────

const HUBBLE = 'https://api.dev.myhubble.money';
const login = { status: 200, body: { token: 'jwt-1', expiresInSecs: 3600 } };
const successOrder = (ref) => ({
  id: 'ord_1', referenceId: ref, status: 'SUCCESS', failureReason: null,
  vouchers: [{ id: 'v1', cardType: 'CARD_AND_PIN_NO_SECURED', cardNumber: '6001 2345', cardPin: '9988', validTill: '2027-12-31', amount: 500 }],
});

describe('Hubble adapter', () => {
  beforeEach(() => {
    setEnv({ HUBBLE_BASE_URL: `${HUBBLE}/`, HUBBLE_CLIENT_ID: 'client', HUBBLE_CLIENT_SECRET: 'secret', HUBBLE_TIMEOUT_MS: 5000 });
    hubble.__resetToken();
  });

  it('signs in once, then sends the bearer token and a request id on every call', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'GET /v1/partners/products': { body: { data: [] } },
    });
    await hubble.catalogue();
    await hubble.catalogue();
    expect(calls.map((c) => c.key)).toEqual(['POST /v1/partners/auth/login', 'GET /v1/partners/products', 'GET /v1/partners/products']);
    expect(calls[0].body).toEqual({ clientId: 'client', clientSecret: 'secret' });
    expect(calls[0].url).toBe(`${HUBBLE}/v1/partners/auth/login`); // trailing slash in the setting is fine
    expect(calls[1].headers.authorization).toBe('Bearer jwt-1');
    expect(calls[1].headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1].headers['x-request-id']).not.toBe(calls[2].headers['x-request-id']);
    expect(calls[1].headers['x-client-secret']).toBeUndefined();
  });

  it('signs in again once when the token is refused', async () => {
    let n = 0;
    fakeServer({
      'POST /v1/partners/auth/login': () => ({ status: 200, body: { token: `jwt-${++n}`, expiresInSecs: 3600 } }),
      'GET /v1/partners/products': ({ headers }) => (headers.authorization === 'Bearer jwt-1' ? { status: 401, body: { code: 'AUTHENTICATION_FAILED' } } : { body: { data: [] } }),
    });
    await expect(hubble.catalogue()).resolves.toEqual([]);
    expect(n).toBe(2);
  });

  it('treats a refused sign-in as unavailable, never as a failed order', async () => {
    fakeServer({ 'POST /v1/partners/auth/login': { status: 403, body: { code: 'AUTHENTICATION_FAILED' } } });
    await expect(hubble.issue({ reference: 'r1', providerBrandId: 'b1', amountPaise: 50000, customer: {} })).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it('reads the catalogue: active brands only, fixed and flexible face values in paise', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'GET /v1/partners/products': {
        body: {
          data: [
            {
              id: 'b-fixed', status: 'ACTIVE', title: 'Fixed Mart', brandDescription: 'Groceries', category: ['FOOD', 'GROCERY'],
              denominationType: 'FIXED', logoUrl: 'https://img/logo.png', thumbnailUrl: 'https://img/thumb.png',
              termsAndConditions: ['Valid online', 'No cash back'],
              amountRestrictions: { minVoucherAmount: 100, maxVoucherAmount: 2000, denominations: [100, 250, '500', 5000] },
            },
            {
              id: 'b-flex', status: 'ACTIVE', title: 'Flexi Wear', category: ['FASHION'], denominationType: 'FLEXIBLE', thumbnailUrl: 'https://img/t2.png',
              amountRestrictions: { minVoucherAmount: 200, maxVoucherAmount: 10000, maxOrderAmount: 1500, denominations: null },
            },
            { id: 'b-off', status: 'INACTIVE', title: 'Gone', denominationType: 'FIXED', amountRestrictions: { denominations: [100] } },
            { id: 'b-none', status: 'ACTIVE', title: 'Too big', denominationType: 'FIXED', amountRestrictions: { maxVoucherAmount: 50, denominations: [100] } },
          ],
          nextCursor: null,
        },
      },
    });
    expect(await hubble.catalogue()).toEqual([
      {
        providerBrandId: 'b-fixed', name: 'Fixed Mart', category: 'FOOD', description: 'Groceries', terms: 'Valid online\nNo cash back',
        logoUrl: 'https://img/logo.png', denominationsPaise: [10000, 25000, 50000],
      },
      {
        providerBrandId: 'b-flex', name: 'Flexi Wear', category: 'FASHION', description: null, terms: null,
        logoUrl: 'https://img/t2.png', denominationsPaise: [25000, 50000, 100000],
      },
    ]);
  });

  it('places an order the way Hubble documents it and reads the voucher', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': ({ body }) => ({ status: 201, body: successOrder(body.referenceId) }),
    });
    const result = await hubble.issue({
      reference: '6f9c1a52-1111-4222-8333-944455556666', providerBrandId: 'b-fixed', amountPaise: 50000,
      customer: { name: "Asha O'Neil #1", email: 'asha@example.com', phone: '+919876543210' },
    });
    expect(calls[1].body).toEqual({
      productId: 'b-fixed',
      referenceId: '6f9c1a52-1111-4222-8333-944455556666',
      amount: 500,
      denominationDetails: [{ denomination: 500, quantity: 1 }],
      customerDetails: { name: 'Asha O Neil', phoneNumber: '9876543210', email: 'asha@example.com' },
    });
    expect(result).toEqual({ status: 'issued', providerOrderRef: 'ord_1', code: '6001 2345', pin: '9988', validUntil: '2027-12-31' });
  });

  it('uses the PIN as the code when a card has no number', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': { status: 201, body: { id: 'ord_2', status: 'SUCCESS', vouchers: [{ cardType: 'PIN_NO_SECURED', cardNumber: null, cardPin: '4455', validTill: null }] } },
    });
    expect(await hubble.issue({ reference: 'r2', providerBrandId: 'b', amountPaise: 10000, customer: {} }))
      .toEqual({ status: 'issued', providerOrderRef: 'ord_2', code: '4455', pin: null, validUntil: null });
  });

  it('holds the coins while Hubble is still processing, or says success without a code', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': { status: 201, body: { id: 'ord_3', status: 'PROCESSING', vouchers: [] } },
      'GET /v1/partners/orders/by-reference/r4': { body: { id: 'ord_4', status: 'SUCCESS', vouchers: [{ cardNumber: null, cardPin: null }] } },
    });
    await expect(hubble.issue({ reference: 'r3', providerBrandId: 'b', amountPaise: 10000, customer: {} })).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(await hubble.status({ reference: 'r4' })).toEqual({ status: 'pending' });
  });

  it('a 201 FAILED order is a definite failure', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': { status: 201, body: { id: 'ord_5', status: 'FAILED', vouchers: null, failureReason: 'Out of stock at brand' } },
    });
    expect(await hubble.issue({ reference: 'r5', providerBrandId: 'b', amountPaise: 10000, customer: {} }))
      .toEqual({ status: 'failed', reason: 'Out of stock at brand' });
  });

  it('a reused reference (E160) is answered by the existing order, never by "failed"', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': { status: 400, body: { id: 'E160', code: 'DATA_VALIDATION_ERROR', message: 'referenceId already exists' } },
      'GET /v1/partners/orders/by-reference/r6': { body: successOrder('r6') },
    });
    const result = await hubble.issue({ reference: 'r6', providerBrandId: 'b', amountPaise: 50000, customer: {} });
    expect(result.status).toBe('issued');
    expect(result.code).toBe('6001 2345');
  });

  it('E160 while the order is still processing holds the coins', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': { status: 400, body: { id: 'E160', code: 'DATA_VALIDATION_ERROR' } },
      'GET /v1/partners/orders/by-reference/r7': { body: { id: 'ord_7', status: 'PROCESSING', vouchers: [] } },
    });
    await expect(hubble.issue({ reference: 'r7', providerBrandId: 'b', amountPaise: 50000, customer: {} })).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it('other refusals fail the order; account problems are flagged as ours', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': ({ body }) => (body.referenceId === 'stock'
        ? { status: 400, body: { id: 'E158', code: 'OPERATION_NOT_ALLOWED', message: 'Out of stock' } }
        : { status: 400, body: { id: 'E300', code: 'OPERATION_NOT_ALLOWED', message: 'Insufficient wallet balance' } }),
    });
    expect(await hubble.issue({ reference: 'stock', providerBrandId: 'b', amountPaise: 1, customer: {} }))
      .toEqual({ status: 'failed', reason: 'Out of stock', providerFault: false });
    expect(await hubble.issue({ reference: 'wallet', providerBrandId: 'b', amountPaise: 1, customer: {} }))
      .toEqual({ status: 'failed', reason: 'Insufficient wallet balance', providerFault: true });
  });

  it('a 4xx without a Hubble error code is unknown, never a refund', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': { status: 408 },
    });
    await expect(hubble.issue({ reference: 'r10', providerBrandId: 'b', amountPaise: 1, customer: {} })).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it('a voucher of a different value than ordered is held, not recorded', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': ({ body }) => ({ status: 201, body: successOrder(body.referenceId) }), // a ₹500 voucher
      'GET /v1/partners/orders/by-reference/r12': { body: successOrder('r12') },
    });
    await expect(hubble.issue({ reference: 'r11', providerBrandId: 'b', amountPaise: 25000, customer: {} })).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(await hubble.status({ reference: 'r12', amountPaise: 25000 })).toEqual({ status: 'pending' });
    expect((await hubble.status({ reference: 'r12', amountPaise: 50000 })).status).toBe('issued');
  });

  it('server errors and timeouts leave the outcome unknown', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'POST /v1/partners/orders': { status: 500, body: { id: 'E301' } },
      'GET /v1/partners/orders/by-reference/r9': () => new TypeError('fetch failed'),
    });
    await expect(hubble.issue({ reference: 'r8', providerBrandId: 'b', amountPaise: 1, customer: {} })).rejects.toBeInstanceOf(ProviderUnavailable);
    await expect(hubble.status({ reference: 'r9' })).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it('status by reference: 404 is not found, REVERSED and CANCELLED are failures', async () => {
    fakeServer({
      'POST /v1/partners/auth/login': login,
      'GET /v1/partners/orders/by-reference/rev': { body: { id: 'o', status: 'REVERSED', vouchers: null, failureReason: null } },
      'GET /v1/partners/orders/by-reference/can': { body: { id: 'o', status: 'CANCELLED', vouchers: null } },
      'GET /v1/partners/orders/by-reference/missing': { status: 404, body: { id: null, code: 'RESOURCE_NOT_FOUND', message: 'Order not found' } },
      'GET /v1/partners/orders/by-reference/bare': { status: 404 },
    });
    expect(await hubble.status({ reference: 'missing' })).toEqual({ status: 'not_found' });
    // A 404 that is not Hubble's own answer (wrong base URL, a gateway) is unknown: coins stay held.
    await expect(hubble.status({ reference: 'bare' })).rejects.toBeInstanceOf(ProviderUnavailable);
    expect((await hubble.status({ reference: 'rev' })).status).toBe('failed');
    expect((await hubble.status({ reference: 'can' })).status).toBe('failed');
    expect(calls.find((c) => c.key.endsWith('/rev')).url).toBe(`${HUBBLE}/v1/partners/orders/by-reference/rev`);
  });
});

// ── Uber Direct ─────────────────────────────────────────────────────────────

const CUSTOMER = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';
const UBER_PATH = `/v1/customers/${CUSTOMER}`;
const uberToken = { status: 200, body: { access_token: 'uber-token', expires_in: 2592000, token_type: 'Bearer', scope: 'eats.deliveries' } };
const quoteOk = { status: 200, body: { kind: 'delivery_quote', id: 'dqt_abc', fee: 6550, currency: 'inr', currency_type: 'INR', duration: 34, pickup_duration: 9 } };
const place = (line1) => ({ lines: [line1, 'Near the temple'], city: 'Chennai', state: 'Tamil Nadu', postalCode: '600020', country: 'IN' });
const trip = {
  reference: 'req-1',
  pickup: { lat: 13.0067, lng: 80.2571, address: '12 Main Rd, Chennai', place: place('12 Main Rd') },
  drop: { lat: 13.0102, lng: 80.2213, address: '4 Lake View, Chennai', place: place('4 Lake View') },
  parcel: { description: 'Order 7UWQ4T' },
  contacts: { pickup: { name: 'Gupta Stores', phone: '9876543210' }, drop: { name: 'Asha', phone: '+91 98765 01234' } },
};

describe('Uber Direct adapter', () => {
  beforeEach(() => {
    setEnv({ UBER_DIRECT_CUSTOMER_ID: CUSTOMER, UBER_DIRECT_CLIENT_ID: 'uid', UBER_DIRECT_CLIENT_SECRET: 'usecret', UBER_DIRECT_WEBHOOK_SECRET: 'whsec-123456' });
    uber.__resetToken();
  });

  it('quotes with JSON-encoded addresses and keeps Uber’s quote id; an INR fee is paise', async () => {
    fakeServer({ 'POST /oauth/v2/token': uberToken, [`POST ${UBER_PATH}/delivery_quotes`]: quoteOk });
    const q = await uber.quote(trip);
    expect(q).toEqual({ serviceable: true, quoteRef: 'dqt_abc', pricePaise: 6550, etaMinutes: 34 });
    const sent = calls[1].body;
    expect(JSON.parse(sent.pickup_address)).toEqual({ street_address: ['12 Main Rd', 'Near the temple'], city: 'Chennai', state: 'Tamil Nadu', zip_code: '600020', country: 'IN' });
    expect(sent.dropoff_latitude).toBe(13.0102);
    expect(calls[0].body).toContain('scope=eats.deliveries');
    expect(calls[1].headers.authorization).toBe('Bearer uber-token');
  });

  it('refuses a quote in another currency', async () => {
    fakeServer({ 'POST /oauth/v2/token': uberToken, [`POST ${UBER_PATH}/delivery_quotes`]: { body: { id: 'dqt_x', fee: 1099, currency: 'usd' } } });
    expect((await uber.quote(trip)).serviceable).toBe(false);
  });

  it('books against the chosen quote with our reference; pending is not yet a courier', async () => {
    fakeServer({
      'POST /oauth/v2/token': uberToken,
      [`POST ${UBER_PATH}/deliveries`]: { body: { id: 'del_123', status: 'pending', external_id: 'req-1', courier: null } },
    });
    const result = await uber.book({ ...trip, quoteRef: 'dqt_abc' });
    expect(result).toEqual({ bookingRef: 'del_123', providerStatus: 'pending', status: null });
    const sent = calls[1].body;
    expect(sent.quote_id).toBe('dqt_abc');
    expect(sent.external_id).toBe('req-1');
    expect(sent.pickup_phone_number).toBe('+919876543210');
    expect(sent.dropoff_phone_number).toBe('+919876501234');
    expect(sent.manifest_items).toEqual([{ name: 'Order 7UWQ4T', quantity: 1, size: 'small' }]);
  });

  it('a re-book without a quote asks for a fresh one first', async () => {
    fakeServer({
      'POST /oauth/v2/token': uberToken,
      [`POST ${UBER_PATH}/delivery_quotes`]: quoteOk,
      [`POST ${UBER_PATH}/deliveries`]: { body: { id: 'del_9', status: 'pending' } },
    });
    await uber.book(trip);
    expect(calls.find((c) => c.key.endsWith('/deliveries')).body.quote_id).toBe('dqt_abc');
  });

  it('a refused booking is a plain failure; a missing answer is unknown', async () => {
    fakeServer({ 'POST /oauth/v2/token': uberToken, [`POST ${UBER_PATH}/deliveries`]: { status: 400, body: { code: 'invalid_params', message: 'Address undeliverable' } } });
    const refused = await uber.book({ ...trip, quoteRef: 'dqt_abc' }).catch((e) => e);
    expect(refused).not.toBeInstanceOf(DeliveryUnavailable);
    expect(refused.message).toBe('Address undeliverable');

    fakeServer({ 'POST /oauth/v2/token': uberToken, [`POST ${UBER_PATH}/deliveries`]: { status: 503 } });
    await expect(uber.book({ ...trip, quoteRef: 'dqt_abc' })).rejects.toBeInstanceOf(DeliveryUnavailable);
  });

  it('only a validation refusal means nothing was booked; 409 or 408 is unknown', async () => {
    for (const code of [408, 409]) {
      fakeServer({ 'POST /oauth/v2/token': uberToken, [`POST ${UBER_PATH}/deliveries`]: { status: code, body: {} } });
      await expect(uber.book({ ...trip, quoteRef: 'dqt_abc' })).rejects.toBeInstanceOf(DeliveryUnavailable);
    }
  });

  it('a re-book over the cost limit is refused before booking; the booked fee is reported', async () => {
    fakeServer({ 'POST /oauth/v2/token': uberToken, [`POST ${UBER_PATH}/delivery_quotes`]: quoteOk, [`POST ${UBER_PATH}/deliveries`]: { body: { id: 'del_x', status: 'pending', fee: 6550, currency: 'inr' } } });
    await expect(uber.book({ ...trip, maxCostPaise: 6000 })).rejects.toThrow('cost limit');
    expect(calls.some((c) => c.key.endsWith('/deliveries'))).toBe(false);
    expect((await uber.book({ ...trip, maxCostPaise: 7000 })).pricePaise).toBe(6550);
  });

  it('cancelling a booking whose answer was lost finds it by our reference first', async () => {
    fakeServer({
      'POST /oauth/v2/token': uberToken,
      [`GET ${UBER_PATH}/deliveries`]: { body: { data: [{ id: 'del_lost', external_id: 'req-1', status: 'pending' }] } },
      [`POST ${UBER_PATH}/deliveries/del_lost/cancel`]: { body: { id: 'del_lost', status: 'canceled' } },
    });
    expect(await uber.cancel({ reference: 'req-1', bookingRef: null })).toEqual({ cancelled: true });
    expect(calls.some((c) => c.key === `POST ${UBER_PATH}/deliveries/del_lost/cancel`)).toBe(true);
    expect(await uber.cancel({ reference: 'never-booked', bookingRef: null })).toEqual({ cancelled: true });

    fakeServer({ 'POST /oauth/v2/token': uberToken, [`GET ${UBER_PATH}/deliveries`]: { status: 503 } });
    await expect(uber.cancel({ reference: 'req-1', bookingRef: null })).rejects.toBeInstanceOf(DeliveryUnavailable);
  });

  it('maps Uber statuses to ours and reads the courier', async () => {
    fakeServer({
      'POST /oauth/v2/token': uberToken,
      [`GET ${UBER_PATH}/deliveries/del_1`]: { body: { id: 'del_1', status: 'pickup_complete', courier: { name: 'Ravi', phone_number: '+919800000000' } } },
      [`GET ${UBER_PATH}/deliveries/del_2`]: { body: { id: 'del_2', status: 'returned' } },
      [`GET ${UBER_PATH}/deliveries/del_3`]: { body: { id: 'del_3', status: 'shopping_completed' } },
    });
    expect(await uber.status({ reference: 'r', bookingRef: 'del_1' }))
      .toEqual({ found: true, bookingRef: 'del_1', providerStatus: 'pickup_complete', status: 'picked_up', rider: { name: 'Ravi', phone: '+919800000000' } });
    expect((await uber.status({ reference: 'r', bookingRef: 'del_2' })).status).toBe('failed');
    expect((await uber.status({ reference: 'r', bookingRef: 'del_3' })).status).toBeNull();
    expect(await uber.status({ reference: 'r', bookingRef: 'del_404' })).toEqual({ found: false });
  });

  it('finds a booking whose answer was lost by our reference, and never guesses', async () => {
    fakeServer({
      'POST /oauth/v2/token': uberToken,
      [`GET ${UBER_PATH}/deliveries`]: { body: { data: [{ id: 'del_a', external_id: 'other', status: 'pending' }, { id: 'del_b', external_id: 'req-1', status: 'pickup' }], next_href: null } },
    });
    expect(await uber.status({ reference: 'req-1', bookingRef: null })).toMatchObject({ found: true, bookingRef: 'del_b', status: 'assigned' });
    expect(await uber.status({ reference: 'req-2', bookingRef: null })).toEqual({ found: false });

    // If the list cannot be read, the request is held (no second booking).
    fakeServer({ 'POST /oauth/v2/token': uberToken, [`GET ${UBER_PATH}/deliveries`]: { status: 404, body: {} } });
    await expect(uber.status({ reference: 'req-1', bookingRef: null })).rejects.toBeInstanceOf(DeliveryUnavailable);
  });

  it('signs in again once when the token is refused', async () => {
    let n = 0;
    fakeServer({
      'POST /oauth/v2/token': () => ({ status: 200, body: { access_token: `t${++n}`, expires_in: 2592000 } }),
      [`GET ${UBER_PATH}/deliveries/del_1`]: ({ headers }) => (headers.authorization === 'Bearer t1' ? { status: 401, body: {} } : { body: { id: 'del_1', status: 'delivered' } }),
    });
    expect((await uber.status({ reference: 'r', bookingRef: 'del_1' })).status).toBe('delivered');
    expect(n).toBe(2);
  });

  it('verifies webhooks with the signing key and reads the documented payload', () => {
    const raw = JSON.stringify({
      id: 'evt_1', kind: 'event.delivery_status', status: 'dropoff', delivery_id: 'del_123', created: '2026-12-27T10:00:00Z',
      data: { id: 'del_123', status: 'dropoff', external_id: 'req-1', courier: { name: 'Ravi', phone_number: '+919800000000' } },
    });
    const sig = crypto.createHmac('sha256', 'whsec-123456').update(raw).digest('hex');
    expect(uber.verifyWebhook({ rawBody: raw, headers: { 'x-uber-signature': sig } })).toBe(true);
    expect(uber.verifyWebhook({ rawBody: raw, headers: { 'x-postmates-signature': sig } })).toBe(true);
    expect(uber.verifyWebhook({ rawBody: `${raw} `, headers: { 'x-uber-signature': sig } })).toBe(false);
    expect(uber.parseWebhook(JSON.parse(raw))).toEqual({
      eventId: 'evt_1', reference: 'req-1', bookingRef: 'del_123', providerStatus: 'dropoff', status: 'in_transit', rider: { name: 'Ravi', phone: '+919800000000' },
    });

    setEnv({ UBER_DIRECT_WEBHOOK_SECRET: undefined });
    expect(uber.verifyWebhook({ rawBody: raw, headers: { 'x-uber-signature': sig } })).toBe(false);
  });
});
