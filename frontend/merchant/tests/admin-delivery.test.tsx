import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import { cleanup, click, byText, fakeServer, render, text, waitFor } from './helpers/render';
import AdminApp from '../src/admin/AdminApp';
import { writeAdminSession } from '../src/admin/adminApi';

/** Admin → Riders (migration 0054). */

const R = '33333333-3333-4333-8333-333333333333';
const META = (total: number) => ({ page: 1, limit: 20, total, totalPages: 1, hasNextPage: false });

afterEach(cleanup);

describe('admin riders', () => {
  beforeEach(() => writeAdminSession({ accessToken: 'admin-token', refreshToken: 'admin-refresh' }));

  it('approves an applicant whose documents are in', async () => {
    const rider = (status: string) => ({
      id: R, fullName: 'Ravi Kumar', phone: '9800000001', vehicleType: 'scooter', vehicleNumber: null, emergencyContactName: null, emergencyContactPhone: null,
      status, statusLabel: status === 'approved' ? 'Approved' : 'Waiting for approval', statusReason: null, isOnline: false, lastSeenAt: null,
      missingDocuments: [], createdAt: '2026-12-01T10:00:00Z', onDelivery: false, email: 'ravi@test',
    });
    const detail = (status: string) => ({ rider: rider(status), documents: [], earnings: { summary: { unpaidPaise: 0, paidPaise: 0, todayPaise: 0, deliveries: 0 }, payouts: [] } });
    const sent = fakeServer([
      ['GET', /^\/admin\/me$/, () => ({ data: { admin: { id: 'me', email: 'admin@cpse.test', fullName: null } } })],
      ['GET', /^\/admin\/riders$/, () => ({ data: { riders: [rider('applied')] }, meta: META(1) })],
      ['GET', new RegExp(`^/admin/riders/${R}$`), () => ({ data: detail('applied') })],
      ['POST', new RegExp(`^/admin/riders/${R}/approve$`), () => ({ data: detail('approved') })],
    ]);
    await render(<Routes><Route path="/admin/*" element={<AdminApp />} /></Routes>, { path: '/admin/riders' });
    await waitFor(() => text().includes('Ravi Kumar'));
    expect(document.querySelector('nav[aria-label="Admin"]')!.textContent).toContain('Delivery');
    await click(byText('button', 'Open'));
    await waitFor(() => text().includes('ravi@test'));
    await click(byText('button', 'Approve'));
    await waitFor(() => sent.some((r) => r.method === 'POST'));
    await waitFor(() => text().includes('Approved'));
    expect(sent.find((r) => r.method === 'POST')!.body).toEqual({});
  });
});

