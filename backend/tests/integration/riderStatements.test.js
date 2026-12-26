/**
 * The weekly rider payout cycle (migration 0068), against real Postgres: weeks
 * are Monday–Sunday in India time, a statement adds up to its lines, "mark
 * paid" settles only up to the week's end and only the amount that was
 * transferred, and nothing is ever settled twice.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql, createUser, authHeader } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { weekOf } = await import('../../src/modules/delivery/statements.service.js');
const { supabaseAdmin } = await import('../../src/lib/supabase.js');
const { call, expectStatus } = flow;

const WEEK = '2026-11-02'; // a Monday, long finished
let n = 0;

beforeEach(async () => {
  await resetDatabase();
});

async function newRider(name) {
  n += 1;
  const id = await createUser({ fullName: name, phone: `+9198000${String(n).padStart(5, '0')}` });
  await sql(`insert into riders (id, full_name, phone, vehicle_type, status) values ($1, $2, $3, 'scooter', 'approved')`, [id, name, `98000${String(n).padStart(5, '0')}`]);
  return { id, auth: authHeader(id) };
}
/** A pay line dated by hand. Corrections need no delivery behind them. */
const line = (rider, amount, at) => {
  n += 1;
  return sql(
    `insert into rider_earnings (rider_id, kind, amount_paise, note, adjustment_key, created_at) values ($1, 'adjustment', $2, 'Test line', $3, $4)`,
    [rider.id, amount, `test-key-${n}`, at]);
};
const pay = (admin, rider, body) => call('post', `/admin/riders/${rider.id}/statement/paid`, admin.auth, { week: WEEK, reference: 'UPI-1', ...body });
const statement = async (admin, rider, week = WEEK) => expectStatus(await call('get', `/admin/riders/${rider.id}/statement?week=${week}`, admin.auth), 200);

describe('the week', () => {
  it('runs Monday to Sunday in India time, whichever day is given', () => {
    const now = new Date('2026-12-26T10:00:00Z');
    for (const day of ['2026-11-02', '2026-11-05', '2026-11-08']) {
      expect(weekOf(day, now)).toEqual({ start: '2026-11-02', endsOn: '2026-11-08', from: '2026-11-01T18:30:00.000Z', to: '2026-11-08T18:30:00.000Z', isOver: true });
    }
    expect(weekOf(undefined, now).start).toBe('2026-12-14');
    // Sunday 23:00 UTC is already Monday in India.
    expect(weekOf(undefined, new Date('2026-12-20T23:00:00Z')).start).toBe('2026-12-14');
    expect(weekOf('2026-12-26', now).isOver).toBe(false);
  });
});

describe('statements', () => {
  it('split pay at the India-time week, carry unpaid pay forward, and total every rider', async () => {
    const admin = await flow.newAdmin();
    const [ravi, meena] = [await newRider('Ravi'), await newRider('Meena')];
    await line(ravi, 1000, '2026-11-01T18:29:59Z'); // Sunday 23:59:59 in India: the week before
    await line(ravi, 3000, '2026-11-01T18:30:00Z'); // Monday 00:00
    await line(ravi, 2000, '2026-11-08T18:29:59Z'); // Sunday 23:59:59
    await line(ravi, 9000, '2026-11-08T18:30:00Z'); // the week after
    await line(meena, 500, '2026-11-04T06:00:00Z');

    const data = expectStatus(await call('get', `/admin/riders/statements?week=2026-11-06&limit=1`, admin.auth), 200);
    expect(data).toMatchObject({ ready: true, week: { start: WEEK, endsOn: '2026-11-08', isOver: true }, totals: { totalPaise: 5500, duePaise: 6500 } });
    expect(data.statements).toHaveLength(1);
    expect(data.statements[0]).toMatchObject({ rider: { id: ravi.id }, otherPaise: 5000, totalPaise: 5000, carriedPaise: 1000, duePaise: 6000 });

    const one = await statement(admin, ravi);
    expect(one.lines.map((l) => l.amountPaise)).toEqual([3000, 2000]);
    expect(one.statement.duePaise).toBe(6000);
  });

  it('a correction made after the week is shown apart, and lowers the next statement', async () => {
    const admin = await flow.newAdmin();
    const ravi = await newRider('Ravi');
    await line(ravi, 5000, '2026-11-04T06:00:00Z');
    await line(ravi, -2000, '2026-11-09T06:00:00Z');
    const one = await statement(admin, ravi);
    expect(one).toMatchObject({ statement: { duePaise: 5000 }, laterCorrectionsPaise: -2000 });
    expectStatus(await pay(admin, ravi, { amountPaise: 5000 }), 201);
    await line(ravi, 3000, '2026-11-17T06:00:00Z');
    expect((await statement(admin, ravi, '2026-11-16')).statement).toMatchObject({ totalPaise: 3000, carriedPaise: -2000, duePaise: 1000 });
  });

  it('a rider with nothing that week gets an empty statement', async () => {
    const admin = await flow.newAdmin();
    const ravi = await newRider('Ravi');
    expect((await statement(admin, ravi)).statement).toMatchObject({ trips: 0, totalPaise: 0, duePaise: 0 });
  });
});

describe('marking a week paid', () => {
  it('settles that week and earlier, leaves later pay, and writes the log', async () => {
    const admin = await flow.newAdmin();
    const ravi = await newRider('Ravi');
    await line(ravi, 1000, '2026-10-28T06:00:00Z');
    await line(ravi, 5000, '2026-11-04T06:00:00Z');
    await line(ravi, 9000, '2026-11-10T06:00:00Z');

    const after = expectStatus(await pay(admin, ravi, { amountPaise: 6000 }), 201);
    expect(after.statement.duePaise).toBe(0);
    expect(after.payouts).toMatchObject([{ amountPaise: 6000, reference: 'UPI-1' }]);
    expect(await sql('select amount_paise, earnings_count from rider_payouts')).toEqual([{ amount_paise: 6000, earnings_count: 2 }]);
    expect(await sql('select amount_paise from rider_earnings where payout_id is null')).toEqual([{ amount_paise: 9000 }]);
    expect((await sql(`select details from admin_actions where action = 'rider_payout_recorded'`))[0].details).toMatchObject({ amountPaise: 6000, week: WEEK });
  });

  it('records nothing when the amount is not what is owed', async () => {
    const admin = await flow.newAdmin();
    const ravi = await newRider('Ravi');
    await line(ravi, 5000, '2026-11-04T06:00:00Z');
    await line(ravi, 200, '2026-11-05T06:00:00Z'); // arrived after the admin read ₹50
    const res = await pay(admin, ravi, { amountPaise: 5000 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('AMOUNT_CHANGED');
    expect(await sql('select 1 from rider_payouts')).toEqual([]);
  });

  it('settles once: a retry, a used reference, and two admins at the same time', async () => {
    const admin = await flow.newAdmin();
    const ravi = await newRider('Ravi');
    await line(ravi, 5000, '2026-11-04T06:00:00Z');
    const both = await Promise.all([pay(admin, ravi, { amountPaise: 5000 }), pay(admin, ravi, { amountPaise: 5000, reference: 'UPI-2' })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await pay(admin, ravi, { amountPaise: 5000 })).status).toBe(409);
    expect((await sql('select sum(amount_paise)::int as paid from rider_payouts'))[0].paid).toBe(5000);
  });

  it('refuses a running week, a debt, and bad input', async () => {
    const admin = await flow.newAdmin();
    const ravi = await newRider('Ravi');
    await line(ravi, 5000, new Date().toISOString());
    const today = new Date().toISOString().slice(0, 10);
    expect((await pay(admin, ravi, { week: today, amountPaise: 5000 })).status).toBe(409);
    await line(ravi, -100, '2026-11-04T06:00:00Z');
    expect((await pay(admin, ravi, { amountPaise: 100 })).status).toBe(409);
    for (const bad of [{ week: '2026-02-30', amountPaise: 1 }, { amountPaise: 1.5 }, { amountPaise: 0 }, { amountPaise: 1, reference: 'x' }]) {
      expect((await pay(admin, ravi, bad)).status).toBe(422);
    }
    expect(await sql('select 1 from rider_payouts')).toEqual([]);
  });
});

describe('who sees what', () => {
  it('a rider sees only their own weeks and cannot reach the admin routes', async () => {
    const [ravi, meena] = [await newRider('Ravi'), await newRider('Meena')];
    await line(ravi, 5000, '2026-11-04T06:00:00Z');
    await line(ravi, 700, '2026-11-08T19:00:00Z'); // Monday 00:30 in India
    await line(meena, 900, '2026-11-04T06:00:00Z');
    const { weeks } = expectStatus(await call('get', '/rider/statements', ravi.auth), 200);
    expect(weeks.map((w) => [w.start, w.endsOn, w.totalPaise, w.unpaidPaise, w.isOver])).toEqual([
      ['2026-11-09', '2026-11-15', 700, 700, true], ['2026-11-02', '2026-11-08', 5000, 5000, true],
    ]);
    expect((await call('get', '/admin/riders/statements', ravi.auth)).status).toBe(403);
    expect((await pay(ravi, ravi, { amountPaise: 5000 })).status).toBe(403);
  });

  it('before the migration: an empty page, and a clear answer on paying', async () => {
    const admin = await flow.newAdmin();
    const ravi = await newRider('Ravi');
    const rpc = vi.spyOn(supabaseAdmin, 'rpc').mockResolvedValue({ data: null, error: { code: 'PGRST202' } });
    try {
      expect(expectStatus(await call('get', '/admin/riders/statements', admin.auth), 200)).toMatchObject({ ready: false, statements: [] });
      expect(expectStatus(await call('get', '/rider/statements', ravi.auth), 200)).toEqual({ weeks: [], ready: false });
      expect((await pay(admin, ravi, { amountPaise: 5000 })).status).toBe(409);
    } finally {
      rpc.mockRestore();
    }
  });
});
