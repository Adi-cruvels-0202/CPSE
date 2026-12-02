import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import { cleanup, click, byLabel, byText, fakeServer, render, text, type, waitFor } from './helpers/render';
import AdminApp from '../src/admin/AdminApp';
import { writeAdminSession } from '../src/admin/adminApi';

/** Admin → Rewards: the earning rules, the summary and customer wallets. */

const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const META = (total: number) => ({ page: 1, limit: 20, total, totalPages: 1, hasNextPage: false });

const settings = (over: Record<string, unknown> = {}) => ({
  isActive: false, earnCoinsPer100: 2, coinValuePaise: 20, minOrderPaiseToEarn: 0, maxCoinsPerOrder: null, firstOrderBonus: 20,
  milestoneOrders: null, milestoneBonus: 0, pendingDays: 0, expiryDays: null, excludedShopCategories: [], updatedAt: '2026-12-01T00:00:00Z',
  redemptionEnabled: false, minRedeemCoins: 0, maxRedeemPercent: 20, maxRedeemCoinsPerOrder: null, maxRedeemPaisePerOrder: null, minOrderPaiseToRedeem: 0, coinsStackWithCoupons: true,
  vouchersEnabled: false, maxVouchersPerDay: 3,
  referralEnabled: false, referrerBonus: 50, refereeBonus: 25, referralMinOrderPaise: 0, maxReferralsPerCustomer: 50, ...over,
});
const summary = { isActive: false, coinValuePaise: 20, issued: 120, adjustedIn: 10, adjustedOut: 0, reversed: 4, expired: 6, redeemed: 0, outstanding: 120, liabilityPaise: 2400, wallets: 3 };
const wallet = (over: Record<string, unknown> = {}) => ({
  available: 50, pending: 0, reserved: 0, lifetimeEarned: 50, lifetimeRedeemed: 0, lifetimeExpired: 0, availableValuePaise: 1000,
  redemptionSuspended: false, redemptionSuspendedReason: null, ...over,
});
const person = { id: C, email: 'asha@test', name: 'Asha Verma', phone: null };

const adminApp = () => <Routes><Route path="/admin/*" element={<AdminApp />} /></Routes>;
const portal = (extra: any[] = []) => fakeServer([
  ['GET', /^\/admin\/me$/, () => ({ data: { admin: { id: 'me', email: 'admin@cpse.test', fullName: null } } })],
  ['GET', /^\/admin\/rewards\/settings$/, () => ({ data: { settings: settings() } })],
  ['GET', /^\/admin\/rewards\/summary$/, () => ({ data: { summary } })],
  ...extra,
]);

beforeEach(() => writeAdminSession({ accessToken: 'admin-token', refreshToken: 'admin-refresh' }));
afterEach(cleanup);

describe('admin rewards', () => {
  it('is in the sidebar and shows what is outstanding', async () => {
    portal();
    await render(adminApp(), { path: '/admin/rewards' });
    await waitFor(() => text().includes('Worth today (liability)'));
    expect(document.querySelector('nav[aria-label="Admin"]')!.textContent).toContain('Rewards');
    expect(text()).toContain('₹24.00');
  });

  it('saves the rules in the API’s units: ₹ to paise, blank to none', async () => {
    const sent = portal([
      ['PUT', /^\/admin\/rewards\/settings$/, (req) => ({ data: { settings: settings(req.body) } })],
    ]);
    await render(adminApp(), { path: '/admin/rewards' });
    await waitFor(() => text().includes('Earning rules'));
    await click(byLabel(/Programme on/));
    await type(byLabel('Minimum order to earn (₹)'), '250');
    await type(byLabel('Milestone: bonus on the Nth completed order'), '5');
    await type(byLabel('Milestone bonus (coins)'), '50');
    await type(byLabel('Coins expire after (days)'), '365');
    await click(byLabel('Pharmacy / Chemist'));
    await click(byLabel(/Customers can use coins/));
    await type(byLabel('Biggest coin discount on one order (₹)'), '50');
    await click(byLabel(/swap coins for brand gift vouchers/));
    await click(byText('button', 'Save rules'));
    await waitFor(() => sent.some((r) => r.method === 'PUT'));
    expect(sent.find((r) => r.method === 'PUT')!.body).toEqual({
      isActive: true, earnCoinsPer100: 2, coinValuePaise: 20, minOrderPaiseToEarn: 25000, maxCoinsPerOrder: null, firstOrderBonus: 20,
      milestoneOrders: 5, milestoneBonus: 50, pendingDays: 0, expiryDays: 365, excludedShopCategories: ['pharmacy'],
      redemptionEnabled: true, minRedeemCoins: 0, maxRedeemPercent: 20, maxRedeemCoinsPerOrder: null, maxRedeemPaisePerOrder: 5000,
      minOrderPaiseToRedeem: 0, coinsStackWithCoupons: true, vouchersEnabled: true, maxVouchersPerDay: 3,
      referralEnabled: false, referrerBonus: 50, refereeBonus: 25, referralMinOrderPaise: 0, maxReferralsPerCustomer: 50,
    });
    await waitFor(() => text().includes('Customers earn coins with these rules'));
  });

  it('removes coins from a wallet with a reason and one idempotency key', async () => {
    const sent = portal([
      ['GET', /^\/admin\/rewards\/wallets$/, () => ({ data: { wallets: [{ customer: person, wallet: wallet() }] }, meta: META(1) })],
      ['GET', new RegExp(`^/admin/rewards/wallets/${C}$`), () => ({ data: { customer: person, wallet: wallet(), entries: [] }, meta: META(0) })],
      ['POST', new RegExp(`^/admin/rewards/wallets/${C}/adjust$`), () => ({ data: { customer: person, wallet: wallet({ available: 40 }), entries: [] } })],
    ]);
    await render(adminApp(), { path: '/admin/rewards' });
    await waitFor(() => text().includes('Earning rules'));
    await click(byText('button', 'Customer wallets'));
    await waitFor(() => text().includes('asha@test'));
    await click(byText('button', 'Open'));
    await waitFor(() => text().includes('Add or remove coins'));
    await type(document.querySelector('select[aria-label="Add or remove"]') as HTMLSelectElement, 'debit');
    await type(document.querySelector('input[aria-label="Coins"]') as HTMLInputElement, '10');
    expect((byText('button', 'Remove 10 coins') as HTMLButtonElement).disabled).toBe(true);
    await type(byLabel(/^Reason/), 'Duplicate bonus');
    await click(byText('button', 'Remove 10 coins'));
    await waitFor(() => text().includes('Removed 10 coins. Logged.'));
    const body = sent.find((r) => r.method === 'POST')!.body;
    expect(body).toMatchObject({ coins: -10, reason: 'Duplicate bonus' });
    expect(body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('admin brand vouchers', () => {
  const brand = (over: Record<string, unknown> = {}) => ({
    id: 'b1', provider: 'mock', providerBrandId: 'mock-swiggy', name: 'Swiggy', category: 'Food', description: null, terms: null, logoUrl: null,
    denominationsPaise: [10000, 20000], isActive: false, sortOrder: 0, ...over,
  });
  const order = { id: 'o1', customer: { id: C, email: 'asha@test', name: 'Asha Verma' }, brand: { id: 'b1', name: 'Swiggy' }, provider: 'mock', valuePaise: 10000, coins: 500,
    status: 'issuing', providerOrderRef: null, hasCode: false, failureReason: null, attempts: 1, lastAttemptAt: null, createdAt: '2026-12-02T10:00:00Z', issuedAt: null, failedAt: null };
  const vouchers = (extra: any[] = []) => portal([
    ['GET', /^\/admin\/vouchers\/summary$/, () => ({ data: { summary: { issued: 4, issuing: 1, failed: 0, coinsSpent: 2000, valueIssuedPaise: 40000 } } })],
    ['GET', /^\/admin\/vouchers\/brands$/, () => ({ data: { brands: [brand()], provider: 'mock' } })],
    ['GET', /^\/admin\/vouchers\/orders$/, () => ({ data: { orders: [order] }, meta: META(1) })],
    ...extra,
  ]);

  it('switches a brand on sale and asks the provider about a voucher still issuing', async () => {
    const sent = vouchers([
      ['PATCH', /^\/admin\/vouchers\/brands\/b1$/, (req) => ({ data: { brand: brand(req.body) } })],
      ['POST', /^\/admin\/vouchers\/orders\/o1\/check$/, () => ({ data: { order: { ...order, status: 'issued', hasCode: true }, outcome: 'issued' } })],
    ]);
    await render(adminApp(), { path: '/admin/rewards' });
    await waitFor(() => text().includes('Earning rules'));
    await click(byText('button', 'Brand vouchers'));
    await waitFor(() => text().includes('Value issued'));
    expect(text()).toContain('₹400.00');
    await click(document.querySelector('input[aria-label="Swiggy on sale"]') as HTMLInputElement);
    await waitFor(() => sent.some((r) => r.method === 'PATCH'));
    expect(sent.find((r) => r.method === 'PATCH')!.body).toEqual({ isActive: true });
    await click(byText('button', 'Ask provider now'));
    await waitFor(() => text().includes('The provider issued it'));
  });
});

describe('admin CPSE coupons', () => {
  it('creates a CPSE-wide coupon in the API units', async () => {
    const coupon = (body: any) => ({ id: 'k1', code: body.code, title: body.title, description: null, discountType: body.discountType, percentOff: null, amountOffPaise: body.amountOffPaise,
      maxDiscountPaise: null, minOrderPaise: body.minOrderPaise, startsAt: '2026-12-02T00:00:00Z', endsAt: null, maxUses: null, maxUsesPerCustomer: 1, audience: body.audience,
      shopCategories: body.shopCategories ?? null, stackableWithCoins: body.stackableWithCoins, isActive: true, uses: 0, discountGivenPaise: 0, createdAt: '2026-12-02T00:00:00Z' });
    let created: any = null;
    const sent = portal([
      ['GET', /^\/admin\/coupons$/, () => ({ data: { coupons: created ? [created] : [] } })],
      ['POST', /^\/admin\/coupons$/, (req) => { created = coupon(req.body); return { status: 201, data: { coupon: created } }; }],
    ]);
    await render(adminApp(), { path: '/admin/rewards' });
    await waitFor(() => text().includes('Earning rules'));
    await click(byText('button', 'CPSE coupons'));
    await waitFor(() => text().includes('New CPSE coupon'));
    await type(byLabel('Code'), 'welcome50');
    await type(byLabel('Title customers see'), '₹50 off your first order');
    await type(byLabel('Amount off (₹)'), '50');
    await type(byLabel('Minimum order (₹)'), '200');
    await type(byLabel('Who can use it') as HTMLSelectElement, 'new');
    await click(byText('button', 'Create coupon'));
    await waitFor(() => text().includes('WELCOME50 is live'));
    expect(sent.find((r) => r.method === 'POST')!.body).toEqual({
      code: 'WELCOME50', title: '₹50 off your first order', discountType: 'flat', amountOffPaise: 5000, minOrderPaise: 20000,
      maxUsesPerCustomer: 1, audience: 'new', stackableWithCoins: true,
    });
  });
});

describe('admin roles', () => {
  const asRole = (role: string, roleLabel: string, permissions: string[], extra: any[] = []) => fakeServer([
    ['GET', /^\/admin\/me$/, () => ({ data: { admin: { id: 'me', email: 'admin@cpse.test', fullName: null, role, roleLabel, permissions } } })],
    ['GET', /^\/admin\/rewards\/settings$/, () => ({ data: { settings: settings() } })],
    ['GET', /^\/admin\/rewards\/summary$/, () => ({ data: { summary } })],
    ...extra,
  ]);

  it('shows only the sections the role allows, and says so if one is opened anyway', async () => {
    asRole('finance', 'Finance', ['overview.view', 'rewards.view', 'rewards.configure', 'rewards.adjust', 'log.view'], [
      ['GET', /^\/admin\/overview$/, () => ({ data: { overview: null } })],
    ]);
    await render(adminApp(), { path: '/admin/verifications' });
    await waitFor(() => text().includes('Not part of your role'));
    const nav = document.querySelector('nav[aria-label="Admin"]')!.textContent!;
    expect(nav).toContain('Rewards');
    expect(nav).not.toContain('Store verification');
    expect(nav).not.toContain('Admins');
    expect(text()).toContain('Your role (Finance) cannot open this page');
  });

  it('a role that may only view rewards sees the rules without the save button', async () => {
    asRole('support', 'Support', ['overview.view', 'rewards.view']);
    await render(adminApp(), { path: '/admin/rewards' });
    await waitFor(() => text().includes('Earning rules'));
    expect(text()).toContain('Your role can see the rules but not change them.');
    expect(() => byText('button', 'Save rules')).toThrow();
  });

  it('a super admin adds an admin with a role', async () => {
    const team = (admins: any[]) => ({
      admins,
      roles: [{ role: 'super_admin', label: 'Super admin', permissions: ['admins.manage'] }, { role: 'finance', label: 'Finance', permissions: ['rewards.adjust'] }, { role: 'support', label: 'Support', permissions: ['support.handle'] }],
    });
    const meRow = { id: 'me', email: 'admin@cpse.test', fullName: null, role: 'super_admin', roleLabel: 'Super admin', permissions: ['admins.manage'], since: '2026-10-01T00:00:00Z' };
    const sent = asRole('super_admin', 'Super admin', ['admins.manage', 'overview.view'], [
      ['GET', /^\/admin\/admins$/, () => ({ data: team([meRow]) })],
      ['POST', /^\/admin\/admins$/, (req) => ({ status: 201, data: team([meRow, { ...meRow, id: 'x', email: req.body.email, role: req.body.role, roleLabel: 'Finance' }]) })],
    ]);
    await render(adminApp(), { path: '/admin/admins' });
    await waitFor(() => text().includes('Add an admin'));
    await type(byLabel('Email'), 'priya@cpse.test');
    await type(byLabel('Role') as HTMLSelectElement, 'finance');
    await click(byText('button', 'Add admin'));
    await waitFor(() => text().includes('priya@cpse.test is now an admin.'));
    expect(sent.find((r) => r.method === 'POST')!.body).toEqual({ email: 'priya@cpse.test', role: 'finance' });
  });
});
