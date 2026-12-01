import { asyncHandler } from '../lib/asyncHandler.js';
import { forbidden, internal } from '../lib/errors.js';
import { can, permissionsFor } from '../lib/adminPermissions.js';
import { supabaseAdmin } from '../lib/supabase.js';

/**
 * The platform admin (migrations 0039, 0045, 0046, 0051). Runs after requireAuth.
 * Being an admin is a row in platform_admins, made only by the operator
 * (`npm run admin -- grant <email>`, or the seed's demo admin), so a
 * signed-in customer or shop owner is refused with 403. Each admin has a role
 * (src/lib/adminPermissions.js); routes check it with requirePermission.
 */
export async function loadAdmin(userId) {
  const { data, error } = await supabaseAdmin
    .from('platform_admins')
    .select('id, email, full_name, role, created_at')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw internal('Could not load the admin.');
  return data ?? null;
}

export const requireAdmin = asyncHandler(async (req, res, next) => {
  const admin = await loadAdmin(req.authUser.id);
  if (!admin) return next(forbidden('This account is not a platform admin.'));
  req.admin = { ...admin, role: admin.role ?? 'super_admin', permissions: permissionsFor(admin.role ?? 'super_admin') };
  return next();
});

/** Runs after requireAdmin: this admin's role must include `permission` (migration 0051). */
export const requirePermission = (permission) => (req, res, next) => {
  if (!req.admin || !can(req.admin.role, permission)) {
    return next(forbidden('Your admin role cannot do this. Ask a super admin if you need it.'));
  }
  return next();
};
