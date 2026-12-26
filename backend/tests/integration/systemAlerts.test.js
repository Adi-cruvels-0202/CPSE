/**
 * Monitoring alerts (migration 0065), against real Postgres: a job or a
 * partner operation that fails three times in a row opens one alert, which
 * closes by itself on the next success; admins see, acknowledge and close it
 * by role; a run cut off by a crash counts once; and watching never breaks
 * what it watches.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { runJob, closeLostRuns } = await import('../../src/jobs/index.js');
const { partner, __mocks } = await import('../../src/modules/delivery/providers/index.js');
const { voucherProvider } = await import('../../src/modules/vouchers/providers/index.js');
const { monitored, recordResult } = await import('../../src/lib/serviceHealth.js');
const { supabaseAdmin } = await import('../../src/lib/supabase.js');
const { env } = await import('../../src/config/env.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
  __mocks.rapido.__reset();
});

async function adminWith(role) {
  const admin = await flow.newAdmin({ fullName: role });
  await sql('update platform_admins set role = $2 where id = $1', [admin.id, role]);
  return admin;
}

const bad = { name: 'expire-offers', everySeconds: 60, run: async () => { throw new Error('column does not exist'); } };
const good = { ...bad, run: async () => ({ ended: 0 }) };
const fail = async (times, job = bad) => { for (let i = 0; i < times; i += 1) await runJob(job, { force: true }); };
const alerts = () => sql('select * from system_alerts order by created_at');
const point = { pickup: { lat: 30.9, lng: 75.85 }, drop: { lat: 30.91, lng: 75.86 }, distanceKm: 2 };

describe('jobs', () => {
  it('opens one alert after three failures in a row, and closes it on the next success', async () => {
    await fail(2);
    expect(await alerts()).toEqual([]);
    await fail(3);
    const [alert, ...rest] = await alerts();
    expect(rest).toEqual([]);
    expect(alert).toMatchObject({ kind: 'job', subject: 'expire-offers', failures: 5, last_error: 'column does not exist', resolved_at: null });

    await runJob(good, { force: true });
    expect((await alerts())[0]).toMatchObject({ id: alert.id, resolution: 'recovered' });

    // The count starts again, and a new problem is a new alert.
    await fail(2);
    expect(await alerts()).toHaveLength(1);
    await fail(1);
    expect(await alerts()).toHaveLength(2);
  });

  it('a success in between means it does not "keep" failing', async () => {
    await fail(2);
    await runJob(good, { force: true });
    await fail(2);
    expect(await alerts()).toEqual([]);
  });

  it('a run that never finished is closed and counted, unless the job has succeeded since', async () => {
    await sql(`insert into job_runs (job, started_at) values ('crashes', now() - interval '2 hours'), ('crashes', now() - interval '3 hours'),
      ('recovered', now() - interval '2 hours'), ('still-going', now() - interval '5 minutes')`);
    await sql(`insert into job_runs (job, started_at, status) values ('recovered', now() - interval '1 hour', 'succeeded')`);
    expect(await closeLostRuns()).toEqual({ closed: 3, counted: 1 });
    expect(await sql('select subject, consecutive_failures as n from service_health')).toEqual([{ subject: 'crashes', n: 1 }]);
    expect(await sql(`select job from job_runs where status = 'running'`)).toEqual([{ job: 'still-going' }]);
    expect(await closeLostRuns()).toEqual({ closed: 0, counted: 0 });
  });
});

describe('partners', () => {
  it('counts each operation apart, so working status checks do not hide failing quotes', async () => {
    __mocks.rapido.__setMode('down');
    for (let i = 0; i < 3; i += 1) await expect(partner('rapido').quote({ reference: 'r', ...point })).rejects.toThrow('did not answer');
    __mocks.rapido.__setMode('normal');
    await partner('rapido').status({ reference: 'r' });
    expect(await alerts()).toEqual([expect.objectContaining({ kind: 'delivery_partner', subject: 'rapido', operation: 'quote', resolved_at: null })]);
    await partner('rapido').quote({ reference: 'r', ...point });
    expect((await alerts())[0].resolution).toBe('recovered');
  });

  it('"not serviceable" is an answer, not a failure', async () => {
    __mocks.rapido.__setMode('unserviceable');
    for (let i = 0; i < 4; i += 1) expect(await partner('rapido').quote({ reference: 'r', ...point })).toMatchObject({ serviceable: false });
    expect(await sql('select * from service_health')).toEqual([]);
  });

  it('a voucher provider that refuses our account counts, and the answer still reaches the caller', async () => {
    const answer = { status: 'failed', reason: 'Bad client id', providerFault: true };
    const provider = monitored('voucher_provider', 'hubble', { issue: async () => answer }, ['issue']);
    for (let i = 0; i < 3; i += 1) expect(await provider.issue({})).toBe(answer);
    expect(await alerts()).toEqual([expect.objectContaining({ kind: 'voucher_provider', subject: 'hubble', operation: 'issue', last_error: 'Bad client id' })]);
    expect(typeof voucherProvider('mock').issue).toBe('function');
  });

  it('never breaks what it watches when the migration is not there', async () => {
    const rpc = vi.spyOn(supabaseAdmin, 'rpc').mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'no function' } });
    const adapter = monitored('delivery_partner', 'rapido', { quote: async () => ({ serviceable: true }) }, ['quote']);
    expect(await adapter.quote()).toEqual({ serviceable: true });
    rpc.mockRejectedValue(new Error('network'));
    expect(await adapter.quote()).toEqual({ serviceable: true });
    rpc.mockRestore();
  });
});

describe('telling admins', () => {
  it('emails the roles that see alerts, once per alert, when a channel is set up', async () => {
    await adminWith('operations');
    await adminWith('super_admin');
    const before = { provider: env.NOTIFY_CHANNEL_PROVIDER, url: env.NOTIFY_WEBHOOK_URL, secret: env.NOTIFY_WEBHOOK_SECRET };
    Object.assign(env, { NOTIFY_CHANNEL_PROVIDER: 'webhook', NOTIFY_WEBHOOK_URL: 'https://notify.test/hook', NOTIFY_WEBHOOK_SECRET: 'x'.repeat(32) });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    try {
      for (let i = 0; i < 5; i += 1) await recordResult({ kind: 'job', subject: 'expire-offers', ok: false, error: 'secret detail' });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(sent).toMatchObject({ channel: 'email', title: 'CPSE: Background job “End offers” keeps failing' });
      expect(JSON.stringify(sent)).not.toContain('secret detail');
    } finally {
      fetchMock.mockRestore();
      Object.assign(env, { NOTIFY_CHANNEL_PROVIDER: before.provider, NOTIFY_WEBHOOK_URL: before.url, NOTIFY_WEBHOOK_SECRET: before.secret });
    }
  });

  it('lists, summarises, acknowledges and closes, by role, and logs it', async () => {
    const ops = await adminWith('operations');
    const support = await adminWith('support');
    await fail(3);

    const seen = expectStatus(await call('get', '/admin/alerts/summary', support.auth), 200);
    expect(seen).toMatchObject({ open: 1, unseen: 1, ready: true, latest: { title: 'Background job “End offers” keeps failing' } });
    const { alerts: [alert] } = expectStatus(await call('get', '/admin/alerts', support.auth), 200);
    expect(alert).toMatchObject({ failures: 3, lastError: 'column does not exist', acknowledgedAt: null, resolvedAt: null });

    expect((await call('post', `/admin/alerts/${alert.id}/acknowledge`, support.auth, {})).status).toBe(403);
    const done = expectStatus(await call('post', `/admin/alerts/${alert.id}/acknowledge`, ops.auth, {}), 200);
    expect(done.alert.acknowledgedBy).toBeTruthy();
    expectStatus(await call('post', `/admin/alerts/${alert.id}/acknowledge`, ops.auth, {}), 200);
    expect(expectStatus(await call('get', '/admin/alerts/summary', ops.auth), 200)).toMatchObject({ open: 1, unseen: 0, latest: null });

    expect((await call('post', `/admin/alerts/${alert.id}/close`, ops.auth, {})).status).toBe(422);
    expectStatus(await call('post', `/admin/alerts/${alert.id}/close`, ops.auth, { reason: 'Partner switched off' }), 200);
    expect((await call('post', `/admin/alerts/${alert.id}/close`, ops.auth, { reason: 'Again' })).status).toBe(409);
    expect(expectStatus(await call('get', '/admin/alerts', ops.auth), 200).alerts).toEqual([]);
    expect(expectStatus(await call('get', '/admin/alerts?state=resolved', ops.auth), 200).alerts).toHaveLength(1);

    // Closing starts the count again.
    await fail(2);
    expect(expectStatus(await call('get', '/admin/alerts/summary', ops.auth), 200).open).toBe(0);

    expect((await sql(`select action from admin_actions where target_type = 'system_alert' order by created_at`)).map((r) => r.action))
      .toEqual(['system_alert_acknowledged', 'system_alert_closed']);
    expect((await call('get', '/admin/alerts/summary', (await flow.newCustomer()).auth)).status).toBe(403);
  });
});

describe('the migration', () => {
  it('can run again, and keeps every value already in the admin log lists', async () => {
    const { readFile } = await import('node:fs/promises');
    const { database } = await import('../helpers/pgSupabase.js');
    const db = await database();
    const list = async () => (await sql(`select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'admin_actions_action'`))[0].d;
    const before = await list();
    for (const value of ['store_approved', 'coupon_campaign_changed', 'rider_payout_recorded', 'system_alert_closed']) expect(before).toContain(`'${value}'`);
    await db.exec(await readFile(new URL('../../migrations/0065_system_alerts.sql', import.meta.url), 'utf8'));
    expect(await list()).toBe(before);
  });
});
