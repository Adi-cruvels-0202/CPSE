import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../src/context/AuthContext.jsx';
import { AppRoutes } from '../src/router.jsx';
import { writeSession } from '../src/lib/tokens.js';
import { customerFixture, mockRoutes, ok, orderDetailFixture, sessionFixture } from './helpers/api.js';

/** CPSE delivery tracking on the order page (migration 0054). */

const ROUTER_FUTURE = { v7_startTransition: true, v7_relativeSplatPath: true };

const delivery = (over = {}) => ({
  id: 'd1', orderId: 'order-1', status: 'assigned', statusLabel: 'Rider on the way to the shop', provider: 'own_fleet', providerLabel: 'CPSE rider',
  distanceKm: 1.4, failureReason: null, cancelReason: null, dropOtp: '7302',
  rider: { name: 'Ravi', phone: '••••••0001', vehicleType: 'scooter' },
  timeline: [{ status: 'requested', label: 'Finding a delivery partner', at: '2026-12-02T10:05:00Z' }, { status: 'assigned', label: 'Rider on the way to the shop', at: '2026-12-02T10:06:00Z' }],
  createdAt: '2026-12-02T10:05:00Z', ...over,
});

function renderOrder(deliveryReply) {
  writeSession(sessionFixture());
  mockRoutes({
    '/me': ok({ customer: customerFixture() }),
    '/notifications/unread-count': ok({ unreadCount: 0 }),
    '/orders/order-1': ok({ order: orderDetailFixture({ status: 'preparing', fulfilmentMode: 'delivery' }) }),
    '/orders/order-1/delivery': ok(deliveryReply),
  });
  return render(
    <MemoryRouter initialEntries={['/orders/order-1']} future={ROUTER_FUTURE}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe('delivery tracking', () => {
  it('shows the rider and the code to give them at the door', async () => {
    renderOrder({ delivery: delivery() });
    expect(await screen.findByLabelText('Delivery code')).toHaveTextContent('7302');
    expect(screen.getByText('Ravi')).toBeInTheDocument();
    expect(screen.getByText(/••••••0001/)).toBeInTheDocument();
  });

  it('shows nothing when the shop delivers with its own staff', async () => {
    renderOrder({ delivery: null });
    await screen.findAllByText(/./);
    expect(screen.queryByLabelText('Delivery code')).not.toBeInTheDocument();
  });
});
