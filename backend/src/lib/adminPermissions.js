/**
 * Admin roles and what each may do (migration 0051). The one place the
 * mapping lives: routes ask `requirePermission('rewards.adjust')`, and the
 * admin apps get the same list from /admin/me to hide what a role cannot do.
 * The server check is the real gate; hiding is only for clarity.
 */

export const PERMISSIONS = Object.freeze([
  'overview.view',
  'stores.view',
  'stores.review',
  'stores.unpublish',
  'accounts.view',
  'accounts.suspend',
  'support.handle',
  'log.view',
  'rewards.view',
  'rewards.configure',
  'rewards.adjust',
  'vouchers.manage',
  'reconciliation.view',
  'delivery.view',
  'delivery.manage',
  'riders.manage',
  'payouts.manage',
  'google.view',
  'google.manage',
  'admins.manage',
]);

export const ROLES = Object.freeze({
  super_admin: PERMISSIONS,
  operations: [
    'overview.view', 'stores.view', 'stores.review', 'stores.unpublish', 'accounts.view', 'support.handle', 'log.view',
    'rewards.view', 'delivery.view', 'delivery.manage', 'riders.manage', 'google.view', 'google.manage',
  ],
  finance: [
    'overview.view', 'stores.view', 'accounts.view', 'log.view', 'rewards.view', 'rewards.configure', 'rewards.adjust',
    'vouchers.manage', 'reconciliation.view', 'delivery.view', 'payouts.manage',
  ],
  support: [
    'overview.view', 'stores.view', 'accounts.view', 'accounts.suspend', 'support.handle', 'log.view', 'rewards.view', 'delivery.view',
    'google.view',
  ],
});

export const ROLE_LABELS = Object.freeze({
  super_admin: 'Super admin',
  operations: 'Operations',
  finance: 'Finance',
  support: 'Support',
});

export const permissionsFor = (role) => ROLES[role] ?? [];
export const can = (role, permission) => permissionsFor(role).includes(permission);
