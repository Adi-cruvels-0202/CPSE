import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../src/context/AuthContext.jsx';
import { AppRoutes } from '../src/router.jsx';
import { writeSession } from '../src/lib/tokens.js';
import { customerFixture, mockRoutes, ok, orderDetailFixture, sessionFixture } from './helpers/api.js';

/** CPSE coins (platform rewards): the wallet page and coins on an order. */

const ROUTER_FUTURE = { v7_startTransition: true, v7_relativeSplatPath: true };

const programme = {
  isActive: true, earnCoinsPer100: 2, coinValuePaise: 20, firstOrderBonus: 20, milestoneOrders: 5, milestoneBonus: 50,
  pendingDays: 7, expiryDays: 365, minOrderPaiseToEarn: 0,
};
const wallet = (over = {}) => ({
  available: 32, pending: 12, reserved: 0, lifetimeEarned: 44, lifetimeRedeemed: 0, lifetimeExpired: 0,
  availableValuePaise: 640, redemptionSuspended: false, redemptionSuspendedReason: null, expiringSoon: null, ...over,
});
const entry = (over = {}) => ({
  id: 'e1', kind: 'earn', label: 'Earned', coins: 12, change: 12, pending: false, availableAfter: 32, pendingAfter: 0,
  reason: 'Earned on order CPSE-261201-ABC123', order: { id: 'order-1', orderNumber: 'CPSE-261201-ABC123' },
  store: { id: 's1', name: 'Sharma Kirana' }, availableAt: '2026-12-01T10:00:00Z', expiresAt: null, byAdmin: false, at: '2026-12-01T10:00:00Z', ...over,
});

function renderAt(path, routes) {
  writeSession(sessionFixture());
  mockRoutes({ '/me': ok({ customer: customerFixture() }), '/notifications/unread-count': ok({ unreadCount: 0 }), ...routes });
  userEvent.setup();
  return render(
    <MemoryRouter initialEntries={[path]} future={ROUTER_FUTURE}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>,
  );
}

const LEDGER_META = { page: 1, limit: 20, total: 2, totalPages: 1, hasNextPage: false };

describe('CPSE coins', () => {
  it('shows usable, pending and earned coins, how to earn, and the history', async () => {
    renderAt('/coins', {
      '/me/rewards': ok({ wallet: wallet(), programme }),
      '/me/rewards/ledger': ok({
        entries: [
          entry(),
          entry({ id: 'e2', kind: 'bonus', label: 'Bonus', coins: 20, change: 20, reason: 'First order bonus' }),
          entry({ id: 'e3', coins: 12, change: 0, pending: true, reason: 'Earned on order CPSE-261201-XYZ999', availableAt: '2026-12-08T10:00:00Z' }),
        ],
      }, LEDGER_META),
    });
    expect(await screen.findByRole('heading', { name: 'CPSE coins' })).toBeInTheDocument();
    expect(screen.getByText('32')).toBeInTheDocument();
    expect(screen.getByText(/worth ₹6\.40/)).toBeInTheDocument();
    expect(screen.getByText('2 coins for every ₹100 you spend')).toBeInTheDocument();
    expect(screen.getByText('20 bonus coins on your first order')).toBeInTheDocument();
    expect(await screen.findByText('First order bonus')).toBeInTheDocument();
    expect(screen.getByText('+20')).toBeInTheDocument();
    expect(screen.getByText('12 pending')).toBeInTheDocument();
    expect(screen.getByText(/Pending coins become usable 7 days/)).toBeInTheDocument();
  });

  it('says so when the programme is off, and when using coins is paused', async () => {
    renderAt('/coins', {
      '/me/rewards': ok({ wallet: wallet({ redemptionSuspended: true }), programme: { ...programme, isActive: false } }),
      '/me/rewards/ledger': ok({ entries: [] }, { ...LEDGER_META, total: 0 }),
    });
    expect(await screen.findByText(/not being given out right now/)).toBeInTheDocument();
    expect(screen.getByText(/Using coins is paused on your account/)).toBeInTheDocument();
    expect(await screen.findByText(/No coins yet/)).toBeInTheDocument();
  });

  it('shows the coins an order earned on the order page', async () => {
    renderAt('/orders/order-1', {
      '/orders/order-1': ok({ order: orderDetailFixture({ status: 'completed', coins: { earned: 32, reversed: 0 } }) }),
    });
    expect(await screen.findByText(/32 CPSE coins/)).toBeInTheDocument();
  });
});
