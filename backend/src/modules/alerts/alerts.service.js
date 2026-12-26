import { supabaseAdmin } from '../../lib/supabase.js';
import { conflict, internal, notFound } from '../../lib/errors.js';
import { alertTitle } from '../../lib/serviceHealth.js';
import { recordAdminAction } from '../admin/adminLog.js';

/** Admin → Alerts (migration 0065): what keeps failing, and what has recovered. */

const COLUMNS =
  'id, kind, subject, operation, failures, last_error, first_failed_at, last_failed_at, acknowledged_at, acknowledged_by, resolved_at, resolution, created_at';

/** The table or function is not there yet: 0065 has not been applied. */
const MISSING = new Set(['42P01', 'PGRST205', '42883', 'PGRST202']);

const toAlert = (row, admins = new Map()) => ({
  id: row.id,
  kind: row.kind,
  subject: row.subject,
  operation: row.operation || null,
  title: alertTitle(row),
  failures: row.failures,
  lastError: row.last_error ?? null,
  firstFailedAt: row.first_failed_at,
  lastFailedAt: row.last_failed_at,
  openedAt: row.created_at,
  acknowledgedAt: row.acknowledged_at ?? null,
  acknowledgedBy: admins.get(row.acknowledged_by) ?? null,
  resolvedAt: row.resolved_at ?? null,
  resolution: row.resolution ?? null,
});

async function withAdmins(rows) {
  const ids = [...new Set(rows.map((r) => r.acknowledged_by).filter(Boolean))];
  const { data } = ids.length ? await supabaseAdmin.from('platform_admins').select('id, email').in('id', ids) : { data: [] };
  const byId = new Map((data ?? []).map((a) => [a.id, a.email]));
  return rows.map((r) => toAlert(r, byId));
}

/** `GET /admin/alerts/summary`: what the console's badge and banner need. */
export async function summary() {
  const { data, error } = await supabaseAdmin
    .from('system_alerts').select('id, kind, subject, operation, acknowledged_at').is('resolved_at', null).order('created_at', { ascending: false });
  if (error && MISSING.has(error.code)) return { open: 0, unseen: 0, latest: null, ready: false };
  if (error) throw internal('Could not load the alerts.');
  const unseen = (data ?? []).filter((r) => !r.acknowledged_at);
  return { open: (data ?? []).length, unseen: unseen.length, latest: unseen[0] ? { id: unseen[0].id, title: alertTitle(unseen[0]) } : null, ready: true };
}

export async function list({ state = 'open', page = 1, limit = 20 }) {
  const from = (page - 1) * limit;
  let query = supabaseAdmin.from('system_alerts').select(COLUMNS, { count: 'exact' });
  if (state === 'open') query = query.is('resolved_at', null);
  if (state === 'resolved') query = query.not('resolved_at', 'is', null);
  const { data, error, count } = await query.order('created_at', { ascending: false }).range(from, from + limit - 1);
  if (error && MISSING.has(error.code)) return { alerts: [], ready: false, total: 0 };
  if (error) throw internal('Could not load the alerts.');
  return { alerts: await withAdmins(data ?? []), ready: true, total: count ?? 0 };
}

async function load(id) {
  const { data, error } = await supabaseAdmin.from('system_alerts').select(COLUMNS).eq('id', id).maybeSingle();
  if (error && !MISSING.has(error.code)) throw internal('Could not load the alert.');
  if (!data) throw notFound('Alert');
  return data;
}

/** "I am looking at it": the banner goes away, the alert stays open until it recovers. */
export async function acknowledge(admin, id) {
  const row = await load(id);
  if (row.resolved_at) throw conflict('This alert is already closed.');
  if (!row.acknowledged_at) {
    const { data, error } = await supabaseAdmin
      .from('system_alerts')
      .update({ acknowledged_at: new Date().toISOString(), acknowledged_by: admin.id })
      .eq('id', id).is('acknowledged_at', null).is('resolved_at', null)
      .select('id').maybeSingle();
    if (error) throw internal('Could not save that.');
    if (data) await recordAdminAction(admin, { action: 'system_alert_acknowledged', targetType: 'system_alert', targetId: id, targetLabel: alertTitle(row) });
  }
  return { alert: (await withAdmins([await load(id)]))[0] };
}

/** For something that will not recover by itself, such as a partner switched off. Counting starts again. */
export async function close(admin, id, { reason }) {
  const row = await load(id);
  const { data: closed, error } = await supabaseAdmin.rpc('close_system_alert', { p_alert_id: id });
  if (error) throw internal('Could not close the alert.');
  if (!closed) throw conflict('This alert is already closed.');
  await recordAdminAction(admin, { action: 'system_alert_closed', targetType: 'system_alert', targetId: id, targetLabel: alertTitle(row), reason });
  return { alert: (await withAdmins([await load(id)]))[0] };
}
