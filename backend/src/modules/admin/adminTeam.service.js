import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, forbidden, internal, notFound } from '../../lib/errors.js';
import { ROLES, ROLE_LABELS, permissionsFor } from '../../lib/adminPermissions.js';
import { recordAdminAction } from './adminLog.js';

/**
 * The admin team (migration 0051): who is an admin and with which role.
 * Only a super admin (`admins.manage`) gets here. Two rules keep the portal
 * from locking itself out: nobody changes or removes their own access, and
 * the last super admin cannot be demoted or removed.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

const toTeamMember = (row) => ({
  id: row.id,
  email: row.email,
  fullName: row.full_name ?? null,
  role: row.role,
  roleLabel: ROLE_LABELS[row.role] ?? row.role,
  permissions: permissionsFor(row.role),
  since: row.created_at,
});

export const ROLE_LIST = Object.keys(ROLES).map((role) => ({ role, label: ROLE_LABELS[role], permissions: ROLES[role] }));

export async function listAdmins() {
  const { data, error } = await supabaseAdmin.from('platform_admins').select('id, email, full_name, role, created_at').order('created_at');
  fail(error, 'Could not load the admins.');
  return { admins: (data ?? []).map(toTeamMember), roles: ROLE_LIST };
}

async function adminRow(adminId) {
  const { data, error } = await supabaseAdmin.from('platform_admins').select('id, email, full_name, role, created_at').eq('id', adminId).maybeSingle();
  fail(error, 'Could not load the admin.');
  if (!data) throw notFound('Admin');
  return data;
}

async function superAdminCount() {
  const { count, error } = await supabaseAdmin.from('platform_admins').select('id', { count: 'exact', head: true }).eq('role', 'super_admin');
  fail(error, 'Could not count super admins.');
  return count ?? 0;
}

const lastSuperAdmin = () => new AppError(409, 'LAST_SUPER_ADMIN', 'There must always be at least one super admin.');

/** Makes an existing customer-app account an admin with `role`. */
export async function addAdmin(by, { email, role }) {
  const { data: person, error } = await supabaseAdmin
    .from('customers')
    .select('id, email, full_name, suspended_at')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();
  fail(error, 'Could not look up the account.');
  if (!person) throw notFound('Account');
  if (person.suspended_at) throw conflict('This account is suspended. Reinstate it first.');
  const { data: merchant } = await supabaseAdmin.from('merchants').select('id').eq('id', person.id).maybeSingle();
  if (merchant) throw conflict('This is a shop account. An admin needs their own account, separate from any shop.');
  const { data: existing } = await supabaseAdmin.from('platform_admins').select('id').eq('id', person.id).maybeSingle();
  if (existing) throw conflict('This account is already an admin.');

  const { error: insertError } = await supabaseAdmin
    .from('platform_admins')
    .insert({ id: person.id, email: person.email, full_name: person.full_name ?? null, role });
  fail(insertError, 'Could not add the admin.');
  await recordAdminAction(by, { action: 'admin_added', targetType: 'admin', targetId: person.id, targetLabel: person.email, details: { role } });
  return listAdmins();
}

export async function changeRole(by, adminId, { role, reason }) {
  if (adminId === by.id) throw forbidden('You cannot change your own role. Ask another super admin.');
  const row = await adminRow(adminId);
  if (row.role === role) throw conflict(`This admin is already ${ROLE_LABELS[role]}.`);
  if (row.role === 'super_admin' && (await superAdminCount()) <= 1) throw lastSuperAdmin();
  const { error } = await supabaseAdmin.from('platform_admins').update({ role }).eq('id', adminId);
  fail(error, 'Could not change the role.');
  await recordAdminAction(by, {
    action: 'admin_role_changed', targetType: 'admin', targetId: adminId, targetLabel: row.email, reason, details: { from: row.role, to: role },
  });
  return listAdmins();
}

export async function removeAdmin(by, adminId, { reason }) {
  if (adminId === by.id) throw forbidden('You cannot remove yourself. Ask another super admin.');
  const row = await adminRow(adminId);
  if (row.role === 'super_admin' && (await superAdminCount()) <= 1) throw lastSuperAdmin();
  const { error } = await supabaseAdmin.from('platform_admins').delete().eq('id', adminId);
  fail(error, 'Could not remove the admin.');
  await recordAdminAction(by, { action: 'admin_removed', targetType: 'admin', targetId: adminId, targetLabel: row.email, reason, details: { role: row.role } });
  return listAdmins();
}
