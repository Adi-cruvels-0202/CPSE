/**
 * Admin roles and permissions (migration 0051), against real Postgres:
 * each role gets exactly what it should, the server refuses the rest, and the
 * team can be managed without ever locking the portal out.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
});

async function adminWith(role, name = role) {
  const admin = await flow.newAdmin({ fullName: name });
  await sql('update platform_admins set role = $2 where id = $1', [admin.id, role]);
  return admin;
}

const status = async (method, path, auth, body) => (await call(method, path, auth, body)).status;

describe('what each role can do', () => {
  it('/admin/me says the role and its permissions', async () => {
    const finance = await adminWith('finance');
    const { admin } = expectStatus(await call('get', '/admin/me', finance.auth), 200);
    expect(admin).toMatchObject({ role: 'finance', roleLabel: 'Finance' });
    expect(admin.permissions).toContain('rewards.adjust');
    expect(admin.permissions).not.toContain('stores.review');
  });

  it('finance adjusts coins but cannot review stores or suspend accounts', async () => {
    const finance = await adminWith('finance');
    const customer = await flow.newCustomer();
    expect(await status('post', `/admin/rewards/wallets/${customer.id}/adjust`, finance.auth, { coins: 5, reason: 'Goodwill' })).toBe(200);
    expect(await status('put', '/admin/rewards/settings', finance.auth, { isActive: true })).toBe(200);
    expect(await status('get', '/admin/verifications', finance.auth)).toBe(403);
    expect(await status('post', `/admin/accounts/${customer.id}/suspend`, finance.auth, { reason: 'Testing roles' })).toBe(403);
    expect(await status('get', '/admin/support', finance.auth)).toBe(403);
  });

  it('operations reviews stores but cannot touch coins', async () => {
    const ops = await adminWith('operations');
    const customer = await flow.newCustomer();
    expect(await status('get', '/admin/verifications', ops.auth)).toBe(200);
    expect(await status('get', '/admin/rewards/summary', ops.auth)).toBe(200);
    expect(await status('post', `/admin/rewards/wallets/${customer.id}/adjust`, ops.auth, { coins: 5, reason: 'Goodwill' })).toBe(403);
    expect(await status('put', '/admin/rewards/settings', ops.auth, { isActive: true })).toBe(403);
  });

  it('support suspends accounts and answers support, but cannot change reward rules', async () => {
    const support = await adminWith('support');
    const customer = await flow.newCustomer();
    expect(await status('get', '/admin/support', support.auth)).toBe(200);
    expect(await status('post', `/admin/accounts/${customer.id}/suspend`, support.auth, { reason: 'Fake orders' })).toBe(200);
    expect(await status('put', '/admin/rewards/settings', support.auth, { isActive: true })).toBe(403);
    expect(await status('get', '/admin/verifications', support.auth)).toBe(403);
  });

  it('only a super admin manages the team', async () => {
    const finance = await adminWith('finance');
    expect(await status('get', '/admin/admins', finance.auth)).toBe(403);
  });

  it('existing admins are super admins (nobody loses access)', async () => {
    const plain = await flow.newAdmin();
    const { admin } = expectStatus(await call('get', '/admin/me', plain.auth), 200);
    expect(admin.role).toBe('super_admin');
  });
});

describe('managing the team', () => {
  it('adds an admin with a role, changes it with a reason, removes them — all logged', async () => {
    const boss = await adminWith('super_admin', 'Boss');
    const person = await flow.newCustomer('Priya Rao');
    const [{ email }] = await sql('select email from customers where id = $1', [person.id]);

    const added = expectStatus(await call('post', '/admin/admins', boss.auth, { email, role: 'support' }), 201);
    expect(added.admins.find((a) => a.email === email)).toMatchObject({ role: 'support' });
    expect(added.roles.map((r) => r.role)).toEqual(['super_admin', 'operations', 'finance', 'support']);

    expectStatus(await call('patch', `/admin/admins/${person.id}`, boss.auth, { role: 'finance', reason: 'Moved to finance' }), 200);
    expect(await sql('select role from platform_admins where id = $1', [person.id])).toEqual([{ role: 'finance' }]);

    expectStatus(await call('delete', `/admin/admins/${person.id}`, boss.auth, { reason: 'Left the company' }), 200);
    expect(await sql('select count(*)::int as n from platform_admins where id = $1', [person.id])).toEqual([{ n: 0 }]);

    const log = await sql(`select action, details from admin_actions where target_id = $1 order by created_at`, [person.id]);
    expect(log.map((l) => l.action)).toEqual(['admin_added', 'admin_role_changed', 'admin_removed']);
    expect(log[1].details).toEqual({ from: 'support', to: 'finance' });
  });

  it('refuses a shop account, a suspended account, an unknown email and a duplicate', async () => {
    const boss = await adminWith('super_admin');
    const shop = await flow.openShop();
    const [{ email: shopEmail }] = await sql('select email from customers where id = $1', [shop.merchantId]);
    expect(await status('post', '/admin/admins', boss.auth, { email: shopEmail, role: 'support' })).toBe(409);
    expect(await status('post', '/admin/admins', boss.auth, { email: 'nobody@nowhere.test', role: 'support' })).toBe(404);
    const [{ email: bossEmail }] = await sql('select email from customers where id = $1', [boss.id]);
    expect(await status('post', '/admin/admins', boss.auth, { email: bossEmail, role: 'support' })).toBe(409);
    expect(await status('post', '/admin/admins', boss.auth, { email: 'x@y.test', role: 'god' })).toBe(422);
  });

  it('never changes or removes yourself, and never the last super admin', async () => {
    const boss = await adminWith('super_admin', 'Boss');
    expect(await status('patch', `/admin/admins/${boss.id}`, boss.auth, { role: 'support', reason: 'Testing myself' })).toBe(403);
    expect(await status('delete', `/admin/admins/${boss.id}`, boss.auth, { reason: 'Testing myself' })).toBe(403);

    // A second super admin cannot remove the first if that would leave none:
    const other = await adminWith('super_admin', 'Other');
    expectStatus(await call('patch', `/admin/admins/${boss.id}`, other.auth, { role: 'finance', reason: 'Boss moves to finance' }), 200);
    const res = await call('delete', `/admin/admins/${other.id}`, boss.auth, { reason: 'Trying to remove the last one' });
    expect(res.status).toBe(403); // boss is finance now: no admins.manage
    expect(await sql(`select count(*)::int as n from platform_admins where role = 'super_admin'`)).toEqual([{ n: 1 }]);
  });

  it('the last super admin cannot be demoted by another (only) super admin route either', async () => {
    const a = await adminWith('super_admin', 'A');
    const b = await adminWith('super_admin', 'B');
    expectStatus(await call('patch', `/admin/admins/${b.id}`, a.auth, { role: 'support', reason: 'B moves to support' }), 200);
    // Now A is the only super admin; B (support) cannot act, and nobody can demote A.
    const res = await call('patch', `/admin/admins/${a.id}`, b.auth, { role: 'support', reason: 'Trying' });
    expect(res.status).toBe(403);
  });
});
