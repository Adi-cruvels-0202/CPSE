import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../src/context/AuthContext.jsx';
import { AppRoutes } from '../src/router.jsx';
import { writeSession } from '../src/lib/tokens.js';
import { created, customerFixture, fail, mockRoutes, ok, sessionFixture } from './helpers/api.js';

/** Brand vouchers bought with CPSE coins (migration 0053). */

const ROUTER_FUTURE = { v7_startTransition: true, v7_relativeSplatPath: true };

const catalogue = (over = {}) => ({
  vouchersEnabled: true, coinValuePaise: 20, availableCoins: 700, redemptionSuspended: false,
  brands: [{ id: 'b1', name: 'Swiggy', category: 'Food', description: null, terms: null, logoUrl: null, options: [{ valuePaise: 10000, coins: 500 }, { valuePaise: 20000, coins: 1000 }] }],
  ...over,
});
const voucher = (over = {}) => ({
  id: 'v1', brand: { id: 'b1', name: 'Swiggy' }, valuePaise: 10000, coins: 500, status: 'issued', code: 'TEST-AAAA-BBBB-CCCC', pin: '123456',
  validUntil: '2027-12-01', failureReason: null, createdAt: '2026-12-02T10:00:00Z', issuedAt: '2026-12-02T10:00:01Z', ...over,
});

function renderVouchers(routes) {
  writeSession(sessionFixture());
  const mocked = mockRoutes({
    '/me': ok({ customer: customerFixture() }),
    '/notifications/unread-count': ok({ unreadCount: 0 }),
    // 'v1/vouchers' is the catalogue only; '/me/vouchers' is the customer's own.
    'v1/vouchers': ok({ ...catalogue() }),
    '/me/vouchers': ok({ vouchers: [] }),
    ...routes,
  });
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/vouchers']} future={ROUTER_FUTURE}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>,
  );
  return { user, ...mocked };
}

const buyCalls = (calls) => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/me/vouchers'));

describe('brand vouchers', () => {
  it('prices each option in coins and greys out what the customer cannot afford', async () => {
    renderVouchers();
    const affordable = await screen.findByRole('button', { name: /swiggy ₹100.00 for 500 coins/i });
    expect(affordable).toBeEnabled();
    expect(screen.getByRole('button', { name: /swiggy ₹200.00 for 1000 coins/i })).toBeDisabled();
  });

  it('asks before using coins, then shows the code', async () => {
    const { user, calls } = renderVouchers({ '/me/vouchers': [ok({ vouchers: [] }), created({ voucher: voucher() }), ok({ vouchers: [voucher()] })] });
    await user.click(await screen.findByRole('button', { name: /swiggy ₹100.00 for 500 coins/i }));
    expect(screen.getByText(/cannot be returned/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Use 500 coins' }));

    expect(await screen.findByText(/voucher worth ₹100.00 is ready/i)).toBeInTheDocument();
    expect(screen.getAllByText('TEST-AAAA-BBBB-CCCC').length).toBeGreaterThan(0);
    const [buy] = buyCalls(calls);
    expect(buy.body).toEqual({ brandId: 'b1', valuePaise: 10000 });
    expect(buy.headers['idempotency-key']).toBeTruthy();
  });

  it('retrying after a dropped connection sends the same request key', async () => {
    const { user, calls } = renderVouchers({
      '/me/vouchers': [ok({ vouchers: [] }), fail(503, 'SERVICE_UNAVAILABLE', 'Try again.'), created({ voucher: voucher() }), ok({ vouchers: [voucher()] })],
    });
    await user.click(await screen.findByRole('button', { name: /swiggy ₹100.00 for 500 coins/i }));
    await user.click(screen.getByRole('button', { name: 'Use 500 coins' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again.');
    await user.click(screen.getByRole('button', { name: 'Use 500 coins' }));
    await waitFor(() => expect(buyCalls(calls)).toHaveLength(2));
    const [first, second] = buyCalls(calls);
    expect(second.headers['idempotency-key']).toBe(first.headers['idempotency-key']);
  });

  it('tells the customer their coins are held while the brand is still issuing', async () => {
    const { user } = renderVouchers({ '/me/vouchers': [ok({ vouchers: [] }), created({ voucher: voucher({ status: 'issuing', code: null, pin: null }) }), ok({ vouchers: [] })] });
    await user.click(await screen.findByRole('button', { name: /swiggy ₹100.00 for 500 coins/i }));
    await user.click(screen.getByRole('button', { name: 'Use 500 coins' }));
    expect(await screen.findByText(/coins are held, not lost/i)).toBeInTheDocument();
  });

  it('says so when vouchers are switched off', async () => {
    renderVouchers({ 'v1/vouchers': ok(catalogue({ vouchersEnabled: false, brands: [] })) });
    expect(await screen.findByText(/vouchers are not available right now/i)).toBeInTheDocument();
  });
});
