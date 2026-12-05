import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, click, byText, fakeServer, render, text, type, waitFor } from './helpers/render';
import OrderDetailModal from '../src/features/orders/OrderDetailModal';
import RiderApp from '../src/rider/RiderApp';
import { writeRiderSession } from '../src/rider/riderApi';

/** CPSE delivery (migration 0054): the shop's panel and the rider app. Admin → Riders is in admin-delivery.test.tsx. */

const S = '11111111-1111-4111-8111-111111111111';
const O = '22222222-2222-4222-8222-222222222222';
const R = '33333333-3333-4333-8333-333333333333';

const order = (over: Record<string, unknown> = {}) => ({
  id: O, orderNumber: 'CPSE-261202-ABC123', status: 'preparing', statusLabel: 'Being prepared', paymentStatus: 'pending',
  paymentMethod: 'cash', fulfilmentMode: 'delivery', allowedActions: ['status:out_for_delivery', 'cancel'],
  customer: { id: 'c1', name: 'Asha Verma', phone: null }, customerNote: null, cancellationReason: null,
  totals: { subtotalPaise: 24000, discountPaise: 0, deliveryFeePaise: 3000, taxPaise: 0, totalPaise: 27000 },
  itemCount: 1, placedAt: '2026-12-02T10:00:00Z', acceptedAt: null, completedAt: null, cancelledAt: null,
  items: [], unavailableItems: [], replacedItems: [], substitutions: [], refundAdjustments: [], refund: null,
  substitutionPreference: 'no_substitutions', canChangeItems: false, itemsChangedAt: null, history: [], ...over,
});
const delivery = (over: Record<string, unknown> = {}) => ({
  id: 'd1', orderId: O, storeId: S, status: 'assigned', statusLabel: 'Rider on the way to the shop', provider: 'own_fleet', providerLabel: 'CPSE rider',
  distanceKm: 1.4, failureReason: null, cancelReason: null, bookingRef: null, pickupOtp: '4821',
  rider: { id: R, name: 'Ravi Kumar', phone: '9800000001', vehicleType: 'scooter', vehicleNumber: 'PB10 AB 1234' }, providerCostPaise: null,
  timeline: [], createdAt: '2026-12-02T10:05:00Z', assignedAt: '2026-12-02T10:06:00Z', pickedUpAt: null, deliveredAt: null, ...over,
});

afterEach(async () => {
  await cleanup();
  vi.unstubAllGlobals();
});

describe('the shop asks for CPSE delivery', () => {
  it('requests a rider, then shows who is coming and the pickup code; hides "Out for delivery"', async () => {
    let current: any = null;
    const sent = fakeServer([
      ['GET', new RegExp(`/orders/${O}$`), () => ({ data: { order: order() } })],
      ['GET', new RegExp(`/orders/${O}/delivery$`), () => ({ data: { delivery: current, canRequest: !current, deliveryOn: true } })],
      ['POST', new RegExp(`/orders/${O}/delivery$`), () => { current = delivery(); return { data: { delivery: current } }; }],
    ]);
    await render(<OrderDetailModal storeId={S} orderId={O} onClose={() => undefined} />);
    await waitFor(() => text().includes('Request CPSE delivery'));
    expect(text()).toContain('Out for delivery');
    await click(byText('button', 'Request CPSE delivery'));
    await waitFor(() => text().includes('Ravi Kumar'));
    expect(sent.some((r) => r.method === 'POST' && /\/delivery$/.test(r.url))).toBe(true);
    expect(text()).toContain('4821');
    expect(() => byText('button', 'Out for delivery')).toThrow();
  });
});

describe('the rider app', () => {
  const me = { id: R, fullName: 'Ravi Kumar', phone: '9800000001', vehicleType: 'scooter', vehicleNumber: null, emergencyContactName: null, emergencyContactPhone: null,
    status: 'approved', statusLabel: 'Approved', statusReason: null, isOnline: true, lastSeenAt: null, documents: [], missingDocuments: [] };
  const active = { id: 'd1', status: 'assigned', statusLabel: 'Rider on the way to the shop', orderNumber: 'CPSE-261202-ABC123', distanceKm: 1.4,
    pickup: { name: 'Sharma Kirana', phone: '9811111111', address: 'Model Town', mapsUrl: null }, drop: { name: 'Asha', phone: '9812345678', address: '45 Model Town', mapsUrl: null },
    collectCashPaise: 27000, payPaise: 4100, createdAt: '2026-12-02T10:05:00Z', pickedUpAt: null, deliveredAt: null, failureReason: null };

  function stubFetch(routes: Record<string, (body: any) => unknown>) {
    const calls: { method: string; url: string; body: any }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = String(url).replace('/api/v1', '').split('?')[0];
      const method = init.method ?? 'GET';
      const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url: path, body });
      const handler = routes[`${method} ${path}`];
      const data = handler ? handler(body) : null;
      return new Response(JSON.stringify(handler ? { success: true, data } : { success: false, error: { code: 'NOT_FOUND', message: 'No fake' } }), { status: handler ? 200 : 404 });
    }));
    return calls;
  }

  it('signs in, and confirms pickup with the shop code', async () => {
    writeRiderSession({ accessToken: 'rider-token', refreshToken: 'rider-refresh' });
    const calls = stubFetch({
      'GET /rider/me': () => ({ rider: me }),
      'GET /rider/offers': () => ({ offers: [] }),
      'GET /rider/deliveries': () => ({ deliveries: [active] }),
      'POST /rider/deliveries/d1/picked-up': () => ({ delivery: { ...active, status: 'picked_up' } }),
    });
    await render(<RiderApp />);
    await waitFor(() => text().includes('No offers right now'));
    await click(byText('button', 'Active'));
    await waitFor(() => text().includes('Collect cash ₹270.00'));
    await type(document.querySelector('input[inputmode="numeric"]') as HTMLInputElement, '4821');
    await click(byText('button', 'Picked up'));
    await waitFor(() => calls.some((c) => c.method === 'POST' && c.url === '/rider/deliveries/d1/picked-up'));
    expect(calls.find((c) => c.url === '/rider/deliveries/d1/picked-up')!.body).toEqual({ otp: '4821' });
  });
});
