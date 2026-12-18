import { supabaseAdmin } from '../../lib/supabase.js';
import { conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { distanceKm } from '../../lib/geo.js';
import { logger } from '../../lib/logger.js';
import { recordAdminAction } from '../admin/adminLog.js';

/**
 * Rider bonuses (migration 0059). Admins make rules; the database's
 * post_rider_earnings() pays them. This module only manages the rules and
 * shows riders what is on offer: it never writes an earning itself.
 *
 * Times are India time (no daylight saving, so a fixed +5:30).
 */

const IST_OFFSET_MS = 330 * 60_000;
const MISSING_TABLE = new Set(['42P01', 'PGRST205']);

const fail = (error, message) => {
  if (error) throw internal(message);
};

/** India-time parts of a moment: date (YYYY-MM-DD), weekday (0 = Sunday), time (HH:MM:SS). */
export function indiaTime(at = new Date()) {
  const d = new Date(at.getTime() + IST_OFFSET_MS);
  const iso = d.toISOString();
  return { date: iso.slice(0, 10), dow: d.getUTCDay(), time: iso.slice(11, 19) };
}

/** Start and end of an India-time day, as instants. */
export function indiaDayBounds(date) {
  const start = new Date(new Date(`${date}T00:00:00Z`).getTime() - IST_OFFSET_MS);
  return { from: start.toISOString(), to: new Date(start.getTime() + 86_400_000).toISOString() };
}

const hhmm = (t) => (t ? String(t).slice(0, 5) : null);

export const toRule = (row, zones = new Map()) => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  amountPaise: row.amount_paise,
  daysOfWeek: (row.days_of_week ?? []).map(Number),
  startTime: hhmm(row.start_time),
  endTime: hhmm(row.end_time),
  targetDeliveries: row.target_deliveries ?? null,
  zone: row.zone_id ? { id: row.zone_id, name: zones.get(row.zone_id)?.name ?? null } : null,
  startsOn: row.starts_on,
  endsOn: row.ends_on ?? null,
  isActive: row.is_active,
  updatedAt: row.updated_at,
});

async function zoneMap(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { data } = await supabaseAdmin.from('delivery_zones').select('id, name, centre_lat, centre_lng, radius_km').in('id', unique);
  return new Map((data ?? []).map((z) => [z.id, z]));
}

// ── Admin ───────────────────────────────────────────────────────────────────

export async function listRules() {
  const { data, error } = await supabaseAdmin.from('rider_incentive_rules').select('*').order('created_at', { ascending: false });
  if (error && MISSING_TABLE.has(error.code)) return { rules: [], available: false };
  fail(error, 'Could not load rider bonuses.');
  const zones = await zoneMap((data ?? []).map((r) => r.zone_id));
  return { rules: (data ?? []).map((r) => toRule(r, zones)), available: true };
}

const COLUMNS = {
  name: 'name', amountPaise: 'amount_paise', daysOfWeek: 'days_of_week', startTime: 'start_time', endTime: 'end_time',
  targetDeliveries: 'target_deliveries', zoneId: 'zone_id', startsOn: 'starts_on', endsOn: 'ends_on', isActive: 'is_active',
};

function toColumns(input) {
  const patch = {};
  for (const [key, column] of Object.entries(COLUMNS)) if (input[key] !== undefined) patch[column] = input[key];
  if (patch.days_of_week) patch.days_of_week = [...new Set(patch.days_of_week)].sort();
  return patch;
}

function saveError(error) {
  if (!error) return;
  if (MISSING_TABLE.has(error.code)) throw conflict('Rider bonuses need database update 0059. Ask the project owner to apply it.');
  if (error.code === '23514') throw unprocessable('INVALID_INCENTIVE', 'Check the bonus: a peak bonus needs a start and end time on the same day; a daily target needs a number of deliveries.');
  if (error.code === '23503') throw unprocessable('INVALID_INCENTIVE', 'That zone does not exist.');
  throw internal('Could not save the bonus.');
}

export async function createRule(admin, input) {
  // Rules count from today on: a back-dated rule would pay old deliveries when they are repaired.
  if (input.startsOn && input.startsOn < indiaTime().date) throw unprocessable('INVALID_INCENTIVE', 'A bonus can start today or later, not in the past.');
  const { data, error } = await supabaseAdmin
    .from('rider_incentive_rules').insert({ ...toColumns(input), kind: input.kind, created_by: admin.id }).select('*').single();
  saveError(error);
  const rule = toRule(data, await zoneMap([data.zone_id]));
  await recordAdminAction(admin, {
    action: 'rider_incentive_created', targetType: 'settings', targetLabel: data.name,
    details: { ruleId: data.id, kind: data.kind, amountPaise: data.amount_paise },
  });
  return { rule };
}

export async function updateRule(admin, ruleId, changes) {
  const { data: row, error: loadError } = await supabaseAdmin.from('rider_incentive_rules').select('*').eq('id', ruleId).maybeSingle();
  if (loadError && MISSING_TABLE.has(loadError.code)) throw notFound('Bonus');
  fail(loadError, 'Could not load the bonus.');
  if (!row) throw notFound('Bonus');
  if (changes.startsOn && changes.startsOn !== row.starts_on && changes.startsOn < indiaTime().date) {
    throw unprocessable('INVALID_INCENTIVE', 'A bonus can start today or later, not in the past.');
  }
  const { data, error } = await supabaseAdmin.from('rider_incentive_rules').update(toColumns(changes)).eq('id', ruleId).select('*').single();
  saveError(error);
  const zones = await zoneMap([row.zone_id, data.zone_id]);
  const before = toRule(row, zones);
  const after = toRule(data, zones);
  const details = { ruleId };
  for (const key of Object.keys(after)) {
    if (key === 'updatedAt') continue;
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) details[key] = { from: before[key], to: after[key] };
  }
  if (Object.keys(details).length > 1) {
    await recordAdminAction(admin, { action: 'rider_incentive_changed', targetType: 'settings', targetLabel: data.name, details });
  }
  return { rule: after };
}

// ── What applies now ────────────────────────────────────────────────────────

/** Live rules on an India-time date and weekday, with their zones. */
export async function rulesOn({ date, dow }) {
  const { data, error } = await supabaseAdmin
    .from('rider_incentive_rules').select('*')
    .eq('is_active', true).lte('starts_on', date).or(`ends_on.is.null,ends_on.gte.${date}`);
  if (error) {
    if (!MISSING_TABLE.has(error.code)) logger.warn('could not load rider bonuses', { reason: error.message });
    return { rules: [], zones: new Map() };
  }
  const rules = (data ?? []).filter((r) => (r.days_of_week ?? []).map(Number).includes(dow));
  return { rules, zones: await zoneMap(rules.map((r) => r.zone_id)) };
}

export function inZone(lat, lng, zone) {
  if (!zone) return false;
  const km = distanceKm(lat, lng, zone.centre_lat, zone.centre_lng);
  return km !== null && km <= Number(zone.radius_km);
}

const zoneOk = (rule, zones, lat, lng) => !rule.zone_id || inZone(lat, lng, zones.get(rule.zone_id));

/** Peak bonuses a delivery from this pickup would earn if finished now. Shown on offers; the database decides at the door. */
export async function peakBonusNow(pickupLat, pickupLng, now = new Date()) {
  const t = indiaTime(now);
  const { rules, zones } = await rulesOn(t);
  return rules
    .filter((r) => r.kind === 'peak' && t.time >= String(r.start_time) && t.time < String(r.end_time) && zoneOk(r, zones, pickupLat, pickupLng))
    .reduce((sum, r) => sum + r.amount_paise, 0);
}

/** For the rider app: today's bonuses and how far along the rider is. */
export async function riderToday(riderId, now = new Date()) {
  const t = indiaTime(now);
  const { rules, zones } = await rulesOn(t);
  if (!rules.length) return { date: t.date, bonuses: [] };
  const { from, to } = indiaDayBounds(t.date);
  const [{ data: done }, { data: earned }] = await Promise.all([
    supabaseAdmin.from('delivery_requests').select('id, pickup_lat, pickup_lng')
      .eq('rider_id', riderId).eq('provider', 'own_fleet').eq('status', 'delivered').gte('delivered_at', from).lt('delivered_at', to),
    supabaseAdmin.from('rider_earnings').select('incentive_rule_id, amount_paise')
      .eq('rider_id', riderId).eq('earned_on', t.date).in('kind', ['peak_bonus', 'target_bonus']),
  ]);
  const earnedBy = new Map();
  for (const e of earned ?? []) earnedBy.set(e.incentive_rule_id, (earnedBy.get(e.incentive_rule_id) ?? 0) + e.amount_paise);
  const bonuses = rules.map((r) => {
    const rule = toRule(r, zones);
    const earnedPaise = earnedBy.get(r.id) ?? 0;
    if (r.kind === 'peak') {
      const state = t.time < String(r.start_time) ? 'later' : t.time < String(r.end_time) ? 'now' : 'over';
      return { ...rule, state, earnedPaise };
    }
    const count = (done ?? []).filter((d) => zoneOk(r, zones, d.pickup_lat, d.pickup_lng)).length;
    return { ...rule, state: earnedPaise > 0 ? 'earned' : 'open', progress: Math.min(count, r.target_deliveries), earnedPaise };
  });
  return { date: t.date, bonuses };
}
