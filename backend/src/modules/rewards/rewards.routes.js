import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { writeLimiter } from '../../middleware/rateLimit.js';
import { requireAuth, requireCustomer } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission } from '../../middleware/requireAdmin.js';
import { respond, respondPage, pageQuery, uuid, ownStore } from '../../lib/merchantRoute.js';
import { SHOP_CATEGORIES } from '../merchantStores/merchantStore.schemas.js';
import * as rewards from './rewards.service.js';

/**
 * Platform rewards (migration 0050).
 *
 *   /me/rewards            the customer's CPSE coin wallet and history
 *   /admin/rewards         rules, wallets, manual adjustments, summary
 */

// ── Customer ────────────────────────────────────────────────────────────────

export const meRewardsRouter = Router();

meRewardsRouter.get('/rewards', ...requireCustomer, respond(async (req) => rewards.myRewards(req.customer.id)));

meRewardsRouter.get(
  '/rewards/ledger',
  ...requireCustomer,
  validate({ query: pageQuery({}, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { entries, total } = await rewards.myLedger(req.customer.id, req.query);
    return { data: { entries }, total };
  }),
);

// ── Admin ───────────────────────────────────────────────────────────────────

export const adminRewardsRouter = Router();
const admin = [requireAuth, requireAdmin];
const may = (permission) => requirePermission(permission);
const customerParams = z.object({ customerId: uuid('customer') }).strict();
const reason = (what) => z.string().trim().min(3, `Say why ${what} (3 characters or more).`).max(300);

adminRewardsRouter.get('/settings', ...admin, may('rewards.view'), respond(async () => ({ settings: await rewards.getSettings() })));

adminRewardsRouter.put(
  '/settings',
  writeLimiter,
  ...admin,
  may('rewards.configure'),
  validate({
    body: z
      .object({
        isActive: z.boolean().optional(),
        earnCoinsPer100: z.number().int().min(0).max(1000).optional(),
        coinValuePaise: z.number().int().min(1).max(100000).optional(),
        minOrderPaiseToEarn: z.number().int().min(0).max(100_000_000).optional(),
        maxCoinsPerOrder: z.number().int().min(1).max(1_000_000).nullable().optional(),
        firstOrderBonus: z.number().int().min(0).max(100000).optional(),
        milestoneOrders: z.number().int().min(2).max(1000).nullable().optional(),
        milestoneBonus: z.number().int().min(0).max(100000).optional(),
        pendingDays: z.number().int().min(0).max(90).optional(),
        expiryDays: z.number().int().min(30).max(3650).nullable().optional(),
        excludedShopCategories: z.array(z.enum(SHOP_CATEGORIES)).max(SHOP_CATEGORIES.length).optional(),
        redemptionEnabled: z.boolean().optional(),
        minRedeemCoins: z.number().int().min(0).max(1_000_000).optional(),
        maxRedeemPercent: z.number().int().min(0).max(100).optional(),
        maxRedeemCoinsPerOrder: z.number().int().min(1).max(1_000_000).nullable().optional(),
        maxRedeemPaisePerOrder: z.number().int().min(1).max(100_000_000).nullable().optional(),
        minOrderPaiseToRedeem: z.number().int().min(0).max(100_000_000).optional(),
        coinsStackWithCoupons: z.boolean().optional(),
        vouchersEnabled: z.boolean().optional(),
        maxVouchersPerDay: z.number().int().min(1).max(100).nullable().optional(),
        referralEnabled: z.boolean().optional(),
        referrerBonus: z.number().int().min(0).max(100000).optional(),
        refereeBonus: z.number().int().min(0).max(100000).optional(),
        referralMinOrderPaise: z.number().int().min(0).max(100_000_000).optional(),
        maxReferralsPerCustomer: z.number().int().min(1).max(10000).nullable().optional(),
      })
      .strict()
      .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one setting.' }),
  }),
  respond(async (req) => ({ settings: await rewards.updateSettings(req.admin, req.body) })),
);

adminRewardsRouter.get('/summary', ...admin, may('rewards.view'), respond(async () => ({ summary: await rewards.summary() })));

adminRewardsRouter.get(
  '/wallets',
  ...admin,
  may('rewards.view'),
  validate({ query: pageQuery({ search: z.string().trim().min(1).max(100).optional() }, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { wallets, total } = await rewards.listWallets(req.query);
    return { data: { wallets }, total };
  }),
);

adminRewardsRouter.get(
  '/wallets/:customerId',
  requireAuth,
  validate({ params: customerParams, query: pageQuery({}, { maxLimit: 100 }) }),
  requireAdmin,
  may('rewards.view'),
  respondPage(async (req) => {
    const { entries, total, ...rest } = await rewards.walletDetail(req.params.customerId, req.query);
    return { data: { ...rest, entries }, total };
  }),
);

adminRewardsRouter.post(
  '/wallets/:customerId/adjust',
  writeLimiter,
  requireAuth,
  validate({ params: customerParams }),
  requireAdmin,
  may('rewards.adjust'),
  validate({
    body: z
      .object({
        coins: z.number().int().min(-1_000_000).max(1_000_000).refine((n) => n !== 0, 'Coins cannot be 0.'),
        reason: reason('the coins are changed'),
        idempotencyKey: z.string().trim().min(8).max(100).optional(),
      })
      .strict(),
  }),
  respond(async (req) => rewards.adjustCoins(req.admin, req.params.customerId, req.body)),
);

adminRewardsRouter.post(
  '/wallets/:customerId/suspend',
  writeLimiter,
  requireAuth,
  validate({ params: customerParams }),
  requireAdmin,
  may('rewards.adjust'),
  validate({ body: z.object({ reason: reason('redemption is suspended') }).strict() }),
  respond(async (req) => rewards.setRedemptionSuspended(req.admin, req.params.customerId, { suspended: true, reason: req.body.reason })),
);

adminRewardsRouter.post(
  '/wallets/:customerId/reinstate',
  writeLimiter,
  requireAuth,
  validate({ params: customerParams }),
  requireAdmin,
  may('rewards.adjust'),
  validate({ body: z.object({ reason: reason('redemption is allowed again') }).strict() }),
  respond(async (req) => rewards.setRedemptionSuspended(req.admin, req.params.customerId, { suspended: false, reason: req.body.reason })),
);

// ── Shop (merchant) ─────────────────────────────────────────────────────────

export const merchantRewardsRouter = Router();

merchantRewardsRouter.get(
  '/:storeId/rewards',
  ...ownStore({ query: pageQuery({}, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { total, ...data } = await rewards.storeRewards(req.store, req.query);
    return { data, total };
  }),
);

merchantRewardsRouter.put(
  '/:storeId/rewards',
  ...ownStore({ body: z.object({ acceptsCoins: z.boolean() }).strict(), write: true }),
  respond(async (req) => {
    const { total, ...data } = await rewards.setStoreParticipation(req.store, req.body);
    return data;
  }),
);
