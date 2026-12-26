import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, internal, notFound } from '../../lib/errors.js';
import { recordAdminAction } from '../admin/adminLog.js';
import { indiaDayBounds, indiaTime } from './incentives.service.js';

/**
 * The weekly rider payout cycle (migration 0068). A week runs Monday to Sunday
 * in India time. Statements are read straight from rider_earnings, so they can
 * never disagree with it; "mark paid" goes through record_rider_payout().
 *
 * No payout provider yet: the admin transfers the money outside CPSE and
 * records the reference here.
 */

const MISSING = new Set(['42883', 'PGRST202', '42P01', 'PGRST205']);
const notReady = () => new AppError(409, 'NOT_READY', 'Weekly statements need database update 0068. Ask the project owner to apply it.');

const DAY_MS = 86_400_000;
const addDays = (date, days) => new Date(new Date(`${date}T00:00:00Z`).getTime() + days * DAY_MS).toISOString().slice(0, 10);

/** The Monday-to-Sunday week an India-time date falls in; without a date, the last finished week. */
export function weekOf(date, now = new Date()) {
  const day = date ?? addDays(indiaTime(now).date, -7);
  const start = addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
  const endsOn = addDays(start, 6);
  const { from } = indiaDayBounds(start);
  const { to } = indiaDayBounds(endsOn);
  return { start, endsOn, from, to, isOver: new Date(to) <= now };
}

const toWeek = ({ start, endsOn, isOver }) => ({ start, endsOn, isOver });

const toRow = (row) => ({
  rider: { id: row.rider_id, name: row.full_name, phone: row.phone },
  trips: Number(row.trips),
  tripsPaise: Number(row.trips_paise),
  bonusPaise: Number(row.bonus_paise),
  otherPaise: Number(row.other_paise),
  totalPaise: Number(row.total_paise),
  carriedPaise: Number(row.carried_paise),
  duePaise: Number(row.due_paise),
});

async function load(week, { riderId = null, limit, offset = 0 }) {
  const { data, error } = await supabaseAdmin.rpc('rider_statements', {
    p_from: week.from, p_to: week.to, p_rider_id: riderId, p_limit: limit, p_offset: offset,
  });
  if (error && MISSING.has(error.code)) return null;
  if (error) throw internal('Could not load the statements.');
  return data ?? [];
}

/** `GET /admin/riders/statements`: every rider with pay in the week, or still owed from before it. */
export async function list({ week: date, page = 1, limit = 20 }) {
  const week = weekOf(date);
  const rows = await load(week, { limit, offset: (page - 1) * limit });
  // The list got shorter while someone was on its last page: the totals come with
  // the rows, so show the first page rather than "nothing owed".
  if (rows?.length === 0 && page > 1) return list({ week: date, page: 1, limit });
  if (!rows) return { data: { week: toWeek(week), statements: [], totals: { totalPaise: 0, duePaise: 0 }, ready: false }, total: 0 };
  return {
    data: {
      week: toWeek(week),
      statements: rows.map(toRow),
      totals: { totalPaise: Number(rows[0]?.all_total_paise ?? 0), duePaise: Number(rows[0]?.all_due_paise ?? 0) },
      ready: true,
    },
    total: Number(rows[0]?.rider_count ?? 0),
  };
}

const PAGE = 1000;

/** Every line of the week. Read in pages, because the database API returns at most 1000 rows at once. */
async function linesOf(riderId, week) {
  const lines = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from('rider_earnings')
      .select('id, request_id, kind, amount_paise, distance_km, note, payout_id, created_at')
      .eq('rider_id', riderId).gte('created_at', week.from).lt('created_at', week.to)
      .order('created_at', { ascending: true }).order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw internal('Could not load the statement.');
    lines.push(...(data ?? []));
    if ((data ?? []).length < PAGE) return lines;
  }
}

/** `GET /admin/riders/:riderId/statement`: one rider's week, line by line, and how it was paid. */
export async function detail(riderId, { week: date }) {
  const week = weekOf(date);
  const { data: rider, error } = await supabaseAdmin.from('riders').select('id, full_name, phone').eq('id', riderId).maybeSingle();
  if (error) throw internal('Could not load the rider.');
  if (!rider) throw notFound('Rider');
  const rows = await load(week, { riderId, limit: 1 });
  if (!rows) throw notReady();
  const lines = await linesOf(riderId, week);
  // Corrections made after the week ended: not part of it, but the admin should
  // know about them before sending money.
  const { data: later, error: laterError } = await supabaseAdmin.from('rider_earnings').select('amount_paise')
    .eq('rider_id', riderId).eq('kind', 'adjustment').is('payout_id', null).gte('created_at', week.to);
  if (laterError) throw internal('Could not load the statement.');
  const payoutIds = [...new Set(lines.map((line) => line.payout_id).filter(Boolean))];
  const { data: payouts, error: payoutError } = payoutIds.length
    ? await supabaseAdmin.from('rider_payouts').select('id, amount_paise, reference, note, created_at').in('id', payoutIds).order('created_at')
    : { data: [] };
  if (payoutError) throw internal('Could not load the payouts.');
  const none = { rider_id: rider.id, full_name: rider.full_name, phone: rider.phone, trips: 0, trips_paise: 0, bonus_paise: 0, other_paise: 0, total_paise: 0, carried_paise: 0, due_paise: 0 };
  return {
    week: toWeek(week),
    statement: toRow(rows[0] ?? none),
    laterCorrectionsPaise: (later ?? []).reduce((sum, line) => sum + line.amount_paise, 0),
    lines: lines.map((line) => ({
      id: line.id, deliveryId: line.request_id ?? null, kind: line.kind, amountPaise: line.amount_paise,
      distanceKm: line.distance_km === null || line.distance_km === undefined ? null : Number(line.distance_km),
      note: line.note ?? null, paid: Boolean(line.payout_id), at: line.created_at,
    })),
    // A payout can also cover earlier weeks, so its amount may be more than this week's pay.
    payouts: (payouts ?? []).map((p) => ({ id: p.id, amountPaise: p.amount_paise, reference: p.reference, note: p.note ?? null, at: p.created_at })),
  };
}

/**
 * `POST /admin/riders/:riderId/statement/paid`. Settles everything the rider
 * was owed up to the end of that week, in one locked step, if it still is
 * exactly `amountPaise`. Using the reference as the key makes a retry harmless.
 */
export async function markPaid(admin, riderId, { week: date, amountPaise, reference, note }) {
  const week = weekOf(date);
  if (!week.isOver) throw conflict('This week is not over yet. Pay it once it has ended.');
  const { data: rider, error: riderError } = await supabaseAdmin.from('riders').select('full_name').eq('id', riderId).maybeSingle();
  if (riderError) throw internal('Could not load the rider.');
  if (!rider) throw notFound('Rider');
  const { data: result, error } = await supabaseAdmin.rpc('record_rider_payout', {
    p_rider_id: riderId, p_reference: reference, p_note: note ?? null, p_recorded_by: admin.id,
    p_before: week.to, p_expected_paise: amountPaise,
  });
  if (error && MISSING.has(error.code)) throw notReady();
  if (error && error.code !== '23505') throw internal('Could not record the payout.');
  if (error || result === 'duplicate_reference') throw conflict('A payout with this reference is already recorded for this rider.');
  if (result === 'not_found') throw notFound('Rider');
  if (result === 'nothing_owed') throw conflict('Nothing is owed to this rider for this week.');
  if (result === 'amount_changed') {
    throw new AppError(409, 'AMOUNT_CHANGED', 'What this rider is owed has changed. Nothing was marked paid. Check the statement again.');
  }
  await recordAdminAction(admin, {
    action: 'rider_payout_recorded', targetType: 'rider', targetId: riderId, targetLabel: rider.full_name,
    details: { amountPaise, reference, week: week.start },
  });
  return detail(riderId, { week: week.start });
}

/** `GET /rider/statements`: the signed-in rider's recent weeks. */
export async function forRider(riderId) {
  const { data, error } = await supabaseAdmin.rpc('rider_statement_weeks', { p_rider_id: riderId, p_limit: 12 });
  if (error && MISSING.has(error.code)) return { weeks: [], ready: false };
  if (error) throw internal('Could not load your statements.');
  const thisWeek = weekOf(indiaTime().date).start;
  return {
    weeks: (data ?? []).map((row) => {
      const start = String(row.week_start instanceof Date ? row.week_start.toISOString() : row.week_start).slice(0, 10);
      return {
        start, endsOn: addDays(start, 6), isOver: start < thisWeek,
        trips: Number(row.trips), tripsPaise: Number(row.trips_paise), bonusPaise: Number(row.bonus_paise),
        otherPaise: Number(row.other_paise), totalPaise: Number(row.total_paise), unpaidPaise: Number(row.unpaid_paise),
      };
    }),
    ready: true,
  };
}
