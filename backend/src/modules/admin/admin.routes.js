import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { authLimiter, writeLimiter } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission, loadAdmin } from '../../middleware/requireAdmin.js';
import { permissionsFor, ROLE_LABELS } from '../../lib/adminPermissions.js';
import { respond, respondPage, pageQuery, uuid } from '../../lib/merchantRoute.js';
import { forbidden } from '../../lib/errors.js';
import { loginSchema } from '../auth/auth.schemas.js';
import { signInWithPassword, endSession, toSession } from '../auth/auth.service.js';
import * as verification from '../verification/verification.service.js';
import { adminSupportRouter } from '../messaging/messaging.routes.js';
import * as portal from './adminPortal.service.js';
import * as team from './adminTeam.service.js';
import { ROLES } from '../../lib/adminPermissions.js';
import { adminRewardsRouter } from '../rewards/rewards.routes.js';
import { adminVouchersRouter } from '../vouchers/voucher.routes.js';
import { adminDeliveryRouter, adminRidersRouter } from '../delivery/delivery.routes.js';
import { adminFinanceRouter } from '../finance/finance.routes.js';
import { adminCouponsRouter, adminReferralsRouter } from '../promotions/promotions.routes.js';
import { adminGoogleRouter } from '../google/google.routes.js';
import { adminPayoutsRouter } from '../payouts/payout.routes.js';
import { adminAlertsRouter } from '../alerts/alerts.routes.js';

/**
 * /admin — the platform admin portal: store verification (roadmap §4 P1),
 * escalated support (§5 P5), and since migration 0045 every store, every
 * account and the admin action log. Every route but sign-in needs a
 * platform_admins row; an admin can do everything here.
 */
export const adminRouter = Router();

const toAdmin = (row) => {
  const role = row.role ?? 'super_admin';
  return { id: row.id, email: row.email, fullName: row.full_name ?? null, role, roleLabel: ROLE_LABELS[role] ?? role, permissions: permissionsFor(role) };
};

adminRouter.post(
  '/auth/login',
  authLimiter,
  validate({ body: loginSchema }),
  respond(async (req) => {
    const data = await signInWithPassword(req.body);
    const admin = await loadAdmin(data.user.id);
    if (!admin) {
      await endSession(data.session.access_token);
      throw forbidden('This account cannot review stores.');
    }
    return { admin: toAdmin(admin), session: toSession(data.session), roles: ['admin'] };
  }),
);

adminRouter.get('/me', requireAuth, requireAdmin, respond(async (req) => ({ admin: toAdmin(req.admin) })));

const statuses = z
  .string()
  .trim()
  .transform((value) => value.split(',').map((part) => part.trim()).filter(Boolean))
  .pipe(z.array(z.enum(['not_submitted', 'pending', 'verified', 'rejected'])).min(1));

const storeParams = z.object({ storeId: uuid('store') }).strict();

adminRouter.get(
  '/verifications',
  requireAuth,
  requireAdmin,
  requirePermission('stores.review'),
  validate({ query: pageQuery({ status: statuses.optional() }, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { stores, total } = await verification.listForReview(req.query);
    return { data: { stores }, total };
  }),
);

adminRouter.get(
  '/verifications/:storeId',
  requireAuth,
  validate({ params: storeParams }),
  requireAdmin,
  requirePermission('stores.review'),
  respond(async (req) => verification.reviewView(req.params.storeId)),
);

adminRouter.get(
  '/verifications/:storeId/documents/:documentId/url',
  requireAuth,
  validate({ params: z.object({ storeId: uuid('store'), documentId: uuid('document') }).strict() }),
  requireAdmin,
  requirePermission('stores.review'),
  respond(async (req) => verification.documentUrl(req.params.storeId, req.params.documentId)),
);

adminRouter.post(
  '/verifications/:storeId/approve',
  writeLimiter,
  requireAuth,
  validate({ params: storeParams }),
  requireAdmin,
  requirePermission('stores.review'),
  validate({ body: z.object({ note: z.string().trim().min(1).max(500).optional() }).strict() }),
  respond(async (req) => verification.decide(req.params.storeId, req.admin, { decision: 'approve', note: req.body.note ?? null })),
);

adminRouter.post(
  '/verifications/:storeId/reject',
  writeLimiter,
  requireAuth,
  validate({ params: storeParams }),
  requireAdmin,
  requirePermission('stores.review'),
  validate({
    body: z
      .object({
        reason: z.string().trim().min(3, 'Tell the merchant what to fix (3 characters or more).').max(500),
        note: z.string().trim().min(1).max(500).optional(),
      })
      .strict(),
  }),
  respond(async (req) =>
    verification.decide(req.params.storeId, req.admin, { decision: 'reject', reason: req.body.reason, note: req.body.note ?? null }),
  ),
);

// Escalated customer support (roadmap §5 P5).
adminRouter.use('/support', adminSupportRouter);

// ── Portal (migration 0045) ─────────────────────────────────────────────────

const reason = (what) => z.string().trim().min(3, `Say why ${what} (3 characters or more).`).max(500);
const search = z.string().trim().min(1).max(100).optional();
const accountParams = z.object({ accountId: uuid('account') }).strict();

adminRouter.get(
  '/overview',
  requireAuth,
  requireAdmin,
  requirePermission('overview.view'),
  respond(async (req) => ({ overview: await portal.overview(req.admin) })),
);

adminRouter.get(
  '/stores',
  requireAuth,
  requireAdmin,
  requirePermission('stores.view'),
  validate({
    query: pageQuery({
      search,
      verification: z.enum(['not_submitted', 'pending', 'verified', 'rejected']).optional(),
      published: z.enum(['yes', 'no']).optional(),
    }, { maxLimit: 50 }),
  }),
  respondPage(async (req) => {
    const { stores, total } = await portal.listStores(req.query);
    return { data: { stores }, total };
  }),
);

adminRouter.get(
  '/stores/:storeId',
  requireAuth,
  validate({ params: storeParams }),
  requireAdmin,
  requirePermission('stores.view'),
  respond(async (req) => portal.storeDetail(req.params.storeId)),
);

adminRouter.post(
  '/stores/:storeId/unpublish',
  writeLimiter,
  requireAuth,
  validate({ params: storeParams }),
  requireAdmin,
  requirePermission('stores.unpublish'),
  validate({ body: z.object({ reason: reason('the store is taken off') }).strict() }),
  respond(async (req) => portal.unpublishStore(req.admin, req.params.storeId, req.body)),
);

adminRouter.get(
  '/accounts',
  requireAuth,
  requireAdmin,
  requirePermission('accounts.view'),
  validate({
    query: pageQuery({
      search,
      kind: z.enum(['all', 'customer', 'merchant']).default('all'),
      status: z.enum(['all', 'active', 'suspended']).default('all'),
    }, { maxLimit: 50 }),
  }),
  respondPage(async (req) => {
    const { accounts, total } = await portal.listAccounts(req.query);
    return { data: { accounts }, total };
  }),
);

adminRouter.get(
  '/accounts/:accountId',
  requireAuth,
  validate({ params: accountParams }),
  requireAdmin,
  requirePermission('accounts.view'),
  respond(async (req) => portal.accountDetail(req.params.accountId)),
);

adminRouter.post(
  '/accounts/:accountId/suspend',
  writeLimiter,
  requireAuth,
  validate({ params: accountParams }),
  requireAdmin,
  requirePermission('accounts.suspend'),
  validate({ body: z.object({ reason: reason('the account is suspended') }).strict() }),
  respond(async (req) => portal.suspendAccount(req.admin, req.params.accountId, req.body)),
);

adminRouter.post(
  '/accounts/:accountId/reinstate',
  writeLimiter,
  requireAuth,
  validate({ params: accountParams }),
  requireAdmin,
  requirePermission('accounts.suspend'),
  validate({ body: z.object({ reason: reason('the account is reinstated') }).strict() }),
  respond(async (req) => portal.reinstateAccount(req.admin, req.params.accountId, req.body)),
);

adminRouter.get(
  '/log',
  requireAuth,
  requireAdmin,
  requirePermission('log.view'),
  validate({
    query: pageQuery({
      targetType: z.enum(['store', 'account', 'admin']).optional(),
      action: z.string().trim().min(1).max(40).optional(),
    }, { maxLimit: 100 }),
  }),
  respondPage(async (req) => {
    const { actions, total } = await portal.listActions(req.query);
    return { data: { actions }, total };
  }),
);

// ── Admin team (migration 0051): super admins only ─────────────────────────

const adminParams = z.object({ adminId: uuid('admin') }).strict();
const roleEnum = z.enum(Object.keys(ROLES));
const teamReason = z.string().trim().min(3, 'Say why (3 characters or more).').max(300);

adminRouter.get('/admins', requireAuth, requireAdmin, requirePermission('admins.manage'), respond(async () => team.listAdmins()));

adminRouter.post(
  '/admins',
  writeLimiter,
  requireAuth,
  requireAdmin,
  requirePermission('admins.manage'),
  validate({ body: z.object({ email: z.string().trim().email().max(254), role: roleEnum }).strict() }),
  respond(async (req) => team.addAdmin(req.admin, req.body), { created: true }),
);

adminRouter.patch(
  '/admins/:adminId',
  writeLimiter,
  requireAuth,
  validate({ params: adminParams }),
  requireAdmin,
  requirePermission('admins.manage'),
  validate({ body: z.object({ role: roleEnum, reason: teamReason }).strict() }),
  respond(async (req) => team.changeRole(req.admin, req.params.adminId, req.body)),
);

adminRouter.delete(
  '/admins/:adminId',
  writeLimiter,
  requireAuth,
  validate({ params: adminParams }),
  requireAdmin,
  requirePermission('admins.manage'),
  validate({ body: z.object({ reason: teamReason }).strict() }),
  respond(async (req) => team.removeAdmin(req.admin, req.params.adminId, req.body)),
);

// Platform rewards: rules, wallets, adjustments (migration 0050).
adminRouter.use('/rewards', adminRewardsRouter);
adminRouter.use('/vouchers', adminVouchersRouter);
adminRouter.use('/delivery', adminDeliveryRouter);
adminRouter.use('/finance', adminFinanceRouter);
adminRouter.use('/riders', adminRidersRouter);
adminRouter.use('/coupons', adminCouponsRouter);
adminRouter.use('/referrals', adminReferralsRouter);
adminRouter.use('/google', adminGoogleRouter);
adminRouter.use('/alerts', adminAlertsRouter);
adminRouter.use('/payouts', adminPayoutsRouter);
