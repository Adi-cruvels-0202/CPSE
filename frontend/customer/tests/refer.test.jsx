import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../src/context/AuthContext.jsx';
import { AppRoutes } from '../src/router.jsx';
import { writeSession } from '../src/lib/tokens.js';
import { customerFixture, mockRoutes, ok, sessionFixture } from './helpers/api.js';

/** Refer a friend (migration 0055). */

const ROUTER_FUTURE = { v7_startTransition: true, v7_relativeSplatPath: true };
const referral = (over = {}) => ({
  enabled: true, code: 'ABCD2345', shareUrl: 'http://localhost/register?ref=ABCD2345', referrerBonus: 50, refereeBonus: 25, minOrderPaise: 0,
  invited: [{ id: 'r1', name: 'Meena', status: 'rewarded', joinedAt: '2026-12-01T10:00:00Z', rewardedAt: '2026-12-02T10:00:00Z' }],
  referredBy: null, canEnterCode: true, ...over,
});

function renderAt(path, routes, { signedIn = true } = {}) {
  if (signedIn) writeSession(sessionFixture());
  const mocked = mockRoutes({ '/me': ok({ customer: customerFixture() }), '/notifications/unread-count': ok({ unreadCount: 0 }), ...routes });
  render(
    <MemoryRouter initialEntries={[path]} future={ROUTER_FUTURE}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>,
  );
  return { user: userEvent.setup(), ...mocked };
}

beforeEach(() => window.localStorage.clear());

describe('refer a friend', () => {
  it('shows my code, what we both get, and the friends who joined', async () => {
    renderAt('/refer', { '/me/referral': ok(referral()) });
    expect(await screen.findByLabelText('Your referral code')).toHaveTextContent('ABCD2345');
    expect(screen.getByText(/you get 50 CPSE coins and they get 25/)).toBeInTheDocument();
    expect(screen.getByText('Meena')).toBeInTheDocument();
    expect(screen.getByText('Coins added')).toBeInTheDocument();
  });

  it("a new customer enters a friend's code", async () => {
    const { user, calls } = renderAt('/refer', {
      '/me/referral': [ok(referral()), ok(referral({ canEnterCode: false, referredBy: { status: 'pending' } }))],
      '/me/referral/apply': ok(referral({ canEnterCode: false, referredBy: { status: 'pending' } })),
    });
    await user.type(await screen.findByLabelText("Friend's code"), 'wxyz6789');
    await user.click(screen.getByRole('button', { name: 'Use code' }));
    await waitFor(() => expect(calls.find((c) => c.url.endsWith('/me/referral/apply'))?.body).toEqual({ code: 'WXYZ6789' }));
    expect(await screen.findByText(/You joined with a friend's code/)).toBeInTheDocument();
  });

  it('a shared sign-up link remembers the code and applies it once signed in', async () => {
    window.localStorage.clear();
    renderAt('/register?ref=abcd2345', {}, { signedIn: false });
    expect(await screen.findByText(/Joining with a friend's code/)).toHaveTextContent('ABCD2345');
    expect(window.localStorage.getItem('cpse.pendingReferral')).toBe('ABCD2345');
  });

  it('applies a remembered code after sign-in, then forgets it', async () => {
    window.localStorage.setItem('cpse.pendingReferral', 'ABCD2345');
    const { calls } = renderAt('/', { '/me/referral/apply': ok(referral()), '/stores': ok({ stores: [] }) });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/me/referral/apply'))).toBe(true));
    await waitFor(() => expect(window.localStorage.getItem('cpse.pendingReferral')).toBeNull());
  });
});
