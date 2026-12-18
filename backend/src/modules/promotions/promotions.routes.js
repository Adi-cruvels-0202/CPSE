import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { writeLimiter } from '../../middleware/rateLimit.js';
import { requireAuth, requireCustomer } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission } from '../../middleware/requireAdmin.js';
import { respond, respondPage, pageQuery, uuid } from '../../lib/merchantRoute.js';
import { SHOP_CATEGORIES } from '../merchantStores/merchantStore.schemas.js';
import * as coupons from './platformCoupons.service.js';
import * as referrals from './referral.service.js';
import * as couponCampaigns from './couponCampaigns.service.js';

/**
 * Platform coupons and referrals (migration 0055).
 *
 *   GET  /me/referral            my code, share link, who I invited
 *   POST /me/referral/apply      a new customer enters a friend's code
 *   /admin/coupons/...           CPSE-wide coupons
 *   /admin/referrals/...         referrals, stopping a suspicious one
 */

export const meReferralRouter = Router();

meReferralRouter.get('/referral', ...requireCustomer, respond(async (req) => referrals.myReferral(req.customer)));
meReferralRouter.post(
  '/referral/apply',
  writeLimiter,
  ...requireCustomer,
  validate({ body: z.object({ code: z.string().trim().min(6).max(12).regex(/^[A-Za-z0-9]+$/, 'Letters and numbers only.') }).strict() }),
  respond(async (req) => referrals.applyCode(req.customer, req.body)),
);

// ── Admin ───────────────────────────────────────────────────────────────────

const admin = [requireAuth, requireAdmin];
const may = (permission) => requirePermission(permission);

const couponFields = {
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).nullable().optional(),
  minOrderPaise: z.number().int().min(0).max(100_000_000).optional(),
  maxDiscountPaise: z.number().int().positive().max(100_000_000).nullable().optional(),
  startsAt: z.string().datetime({ offset: true }).optional(),
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
  maxUses: z.number().int().positive().max(10_000_000).nullable().optional(),
  maxUsesPerCustomer: z.number().int().min(1).max(1000).optional(),
  // Platform coupons look across every shop, so only these audiences make sense.
  audience: z.enum(['all', 'new', 'returning']).optional(),
  shopCategories: z.array(z.enum(SHOP_CATEGORIES)).max(SHOP_CATEGORIES.length).nullable().optional(),
  stackableWithCoins: z.boolean().optional(),
  isActive: z.boolean().optional(),
};

const createBody = z
  .object({
    code: z.string().trim().regex(/^[A-Za-z0-9_-]{3,30}$/, '3–30 letters, numbers, - or _.'),
    discountType: z.enum(['percent', 'flat', 'free_delivery']),
    percentOff: z.number().int().min(1).max(100).nullable().optional(),
    amountOffPaise: z.number().int().min(1).max(100_000_000).nullable().optional(),
    ...couponFields,
  })
  .strict()
  .refine((v) => (v.discountType === 'percent' ? v.percentOff != null && v.amountOffPaise == null
    : v.discountType === 'flat' ? v.amountOffPaise != null && v.percentOff == null
    : v.percentOff == null && v.amountOffPaise == null), { message: 'Give a percent for a percent coupon, an amount for a flat one, and neither for free delivery.' });

export const adminCouponsRouter = Router();

// Coupon campaigns (migration 0061): CPSE coupons under one rupee budget.
const campaignWhen = z.string().datetime({ offset: true, message: 'A date and time like 2026-12-24T18:00:00+05:30.' });
export const couponCampaignFields = {
  name: z.string().trim().min(1).max(80),
  budgetPaise: z.number().int().min(100).max(1_000_000_000),
  startsAt: campaignWhen,
  endsAt: campaignWhen,
  couponIds: z.array(uuid('coupon')).max(50),
};
export const couponCampaignCreate = z.object({ ...couponCampaignFields, couponIds: couponCampaignFields.couponIds.optional() }).strict();
export const couponCampaignUpdate = z
  .object({ ...Object.fromEntries(Object.entries(couponCampaignFields).map(([k, v]) => [k, v.optional()])), isActive: z.boolean().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one change.' });

adminCouponsRouter.get('/campaigns', ...admin, may('rewards.view'), respond(async () => couponCampaigns.list()));
adminCouponsRouter.post('/campaigns', writeLimiter, ...admin, may('rewards.configure'), validate({ body: couponCampaignCreate }),
  respond(async (req) => couponCampaigns.adminCreate(req.admin, req.body), { created: true }));
adminCouponsRouter.patch(
  '/campaigns/:campaignId',
  writeLimiter,
  requireAuth,
  validate({ params: z.object({ campaignId: uuid('campaign') }).strict() }),
  requireAdmin,
  may('rewards.configure'),
  validate({ body: couponCampaignUpdate }),
  respond(async (req) => couponCampaigns.adminUpdate(req.admin, req.params.campaignId, req.body)),
);

adminCouponsRouter.get('/', ...admin, may('rewards.view'), respond(async () => coupons.listCoupons()));
adminCouponsRouter.post('/', writeLimiter, ...admin, may('rewards.configure'), validate({ body: createBody }), respond(async (req) => coupons.createCoupon(req.admin, req.body), { created: true }));
adminCouponsRouter.patch(
  '/:couponId',
  writeLimiter,
  requireAuth,
  validate({ params: z.object({ couponId: uuid('coupon') }).strict() }),
  requireAdmin,
  may('rewards.configure'),
  validate({ body: z.object(couponFields).partial().strict().refine((v) => Object.keys(v).length > 0, { message: 'Send at least one change.' }) }),
  respond(async (req) => coupons.updateCoupon(req.admin, req.params.couponId, req.body)),
);

export const adminReferralsRouter = Router();

adminReferralsRouter.get(
  '/',
  ...admin,
  may('rewards.view'),
  validate({ query: pageQuery({ status: z.enum(['pending', 'rewarded', 'rejected']).optional() }, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { referrals: list, total } = await referrals.listReferrals(req.query);
    return { data: { referrals: list }, total };
  }),
);
adminReferralsRouter.post(
  '/:referralId/reject',
  writeLimiter,
  requireAuth,
  validate({ params: z.object({ referralId: uuid('referral') }).strict() }),
  requireAdmin,
  may('rewards.adjust'),
  validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }).strict() }),
  respond(async (req) => referrals.rejectReferral(req.admin, req.params.referralId, req.body)),
);
