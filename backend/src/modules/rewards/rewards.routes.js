import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { writeLimiter } from '../../middleware/rateLimit.js';
import { requireAuth, requireCustomer } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission } from '../../middleware/requireAdmin.js';
import { respond, respondPage, pageQuery, uuid, ownStore, storeIdParams } from '../../lib/merchantRoute.js';
import { SHOP_CATEGORIES } from '../merchantStores/merchantStore.schemas.js';
import * as rewards from './rewards.service.js';
import * as campaigns from './campaigns.service.js';
import { analytics } from './analytics.service.js';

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

/** `GET /stores/:slug/campaigns` (public): coin campaigns covering this shop right now. */
export const storeCampaignsHandler = [
  validate({ params: z.object({ slug: z.string().trim().min(1).max(60).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/i, 'Not a valid store link.') }).strict() }),
  respond(async (req) => campaigns.forStorePage(req.params.slug)),
];

// ── Campaigns (migration 0060): shared body rules ───────────────────────────

const when = z.string().datetime({ offset: true, message: 'A date and time like 2026-12-24T18:00:00+05:30.' });
const campaignFields = {
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).nullable(),
  kind: z.enum(['multiplier', 'bonus']),
  multiplier: z.number().min(1.1).max(5).multipleOf(0.1),
  bonusCoins: z.number().int().min(1).max(100000),
  minOrderPaise: z.number().int().min(0).max(100_000_000),
  budgetCoins: z.number().int().min(1).max(100_000_000),
  maxPerCustomer: z.number().int().min(1).max(1000).nullable(),
  startsAt: when,
  endsAt: when,
};
const platformFields = {
  shopCategories: z.array(z.enum(SHOP_CATEGORIES)).max(30).nullable(),
  cities: z.array(z.string().trim().min(1).max(60)).max(50).nullable(),
};
const createBody = (fields) => {
  const { kind, name, budgetCoins, startsAt, endsAt, ...rest } = fields;
  return z.object({ kind, name, budgetCoins, startsAt, endsAt, ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v.optional()])) }).strict();
};
const updateBody = (fields) =>
  z.object({ ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])), isActive: z.boolean().optional() })
    .strict()
    .refine((b) => Object.keys(b).length > 0, 'Nothing to change.');
const campaignParams = z.object({ campaignId: uuid('campaign') }).strict();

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

// Coin rules per city (migration 0063): a null value keeps the platform setting.
// The city is free text, so it travels in the body or query, never the path.
const cityName = z.string().trim().min(1).max(100);
adminRewardsRouter.get('/city-rules', ...admin, may('rewards.view'), respond(async () => rewards.listCityRules()));
adminRewardsRouter.put(
  '/city-rules', writeLimiter, ...admin, may('rewards.configure'),
  validate({
    body: z
      .object({
        city: cityName,
        earningEnabled: z.boolean().nullable().optional(),
        earnCoinsPer100: z.number().int().min(0).max(1000).nullable().optional(),
        minOrderPaiseToEarn: z.number().int().min(0).max(100_000_000).nullable().optional(),
        maxCoinsPerOrder: z.number().int().min(1).max(1_000_000).nullable().optional(),
        redemptionEnabled: z.boolean().nullable().optional(),
        maxRedeemPercent: z.number().int().min(0).max(100).nullable().optional(),
        minOrderPaiseToRedeem: z.number().int().min(0).max(100_000_000).nullable().optional(),
        maxRedeemCoinsPerOrder: z.number().int().min(1).max(1_000_000).nullable().optional(),
        maxRedeemPaisePerOrder: z.number().int().min(1).max(100_000_000).nullable().optional(),
      })
      .strict()
      .refine((v) => Object.keys(v).length > 1, { message: 'Send at least one setting.' }),
  }),
  respond(async (req) => {
    const { city, ...rule } = req.body;
    return rewards.saveCityRule(req.admin, city, rule);
  }),
);
adminRewardsRouter.delete(
  '/city-rules', writeLimiter, ...admin, may('rewards.configure'),
  validate({ query: z.object({ city: cityName }).strict() }),
  respond(async (req) => rewards.deleteCityRule(req.admin, req.query.city)),
);

// Reward analytics (migration 0067): India dates, at most 92 days.
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');
adminRewardsRouter.get(
  '/analytics', ...admin, may('rewards.view'),
  validate({ query: z.object({ from: isoDate, to: isoDate }).strict() }),
  respond(async (req) => analytics(req.query)),
);

adminRewardsRouter.get(
  '/campaigns', ...admin, may('rewards.view'),
  validate({ query: z.object({ scope: z.enum(['cpse', 'shops', 'all']).default('all'), state: z.enum(['running', 'upcoming', 'paused', 'awaiting_approval', 'ended', 'all']).default('all') }).strict() }),
  respond(async (req) => campaigns.adminList(req.query)),
);
adminRewardsRouter.post(
  '/campaigns', writeLimiter, ...admin, may('rewards.configure'),
  validate({ body: createBody({ ...campaignFields, ...platformFields }) }),
  respond(async (req) => campaigns.adminCreate(req.admin, req.body), { created: true }),
);
adminRewardsRouter.patch(
  '/campaigns/:campaignId', writeLimiter, requireAuth,
  validate({ params: campaignParams }),
  requireAdmin,
  may('rewards.configure'),
  validate({ body: updateBody({ ...campaignFields, ...platformFields, approved: z.boolean() }) }),
  respond(async (req) => campaigns.adminUpdate(req.admin, req.params.campaignId, req.body)),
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

merchantRewardsRouter.get('/:storeId/campaigns', ...ownStore(), respond(async (req) => campaigns.storeList(req.store)));
merchantRewardsRouter.post(
  '/:storeId/campaigns',
  ...ownStore({ body: createBody(campaignFields), write: true }),
  respond(async (req) => campaigns.storeCreate(req.store, req.merchant.id, req.body), { created: true }),
);
merchantRewardsRouter.patch(
  '/:storeId/campaigns/:campaignId',
  ...ownStore({ params: storeIdParams({ campaignId: uuid('campaign') }), body: updateBody(campaignFields), write: true }),
  respond(async (req) => campaigns.storeUpdate(req.store, req.params.campaignId, req.body)),
);
