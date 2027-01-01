import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission } from '../../middleware/requireAdmin.js';
import { asyncHandler } from '../../lib/asyncHandler.js';
import { respond } from '../../lib/merchantRoute.js';
import { logger } from '../../lib/logger.js';
import { writeLimiter } from '../../middleware/rateLimit.js';
import * as finance from './finance.service.js';
import * as shopCampaigns from './shopCampaigns.service.js';

/** Admin → Finance (spec §4.3): read-only reconciliation, /admin/finance/... */
export const adminFinanceRouter = Router();

const admin = [requireAuth, requireAdmin, requirePermission('reconciliation.view')];

// India dates, at most 92 days (checked in the service).
const rangeQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2026-12-01.'),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2026-12-31.'),
}).strict();

adminFinanceRouter.get('/reconciliation', ...admin, validate({ query: rangeQuery }), respond(async (req) => finance.reconciliation(req.query)));

adminFinanceRouter.get(
  '/reconciliation/shops.csv',
  ...admin,
  validate({ query: rangeQuery }),
  asyncHandler(async (req, res) => {
    const { csv, count, truncated } = await finance.shopsCsv(req.query);
    logger.info('finance discount funding exported', { adminId: req.admin.id, ...req.query, rows: count, truncated });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="cpse-discount-funding-by-shop-${req.query.from}-to-${req.query.to}.csv"`);
    if (truncated) res.setHeader('X-Report-Truncated', 'true');
    res.send(csv);
  }),
);

// What shops owe for their own coin campaigns (migration 0064). Reading needs
// reconciliation.view; recording a collection or write-off needs payouts.manage.
adminFinanceRouter.get('/shop-campaigns', ...admin, respond(async () => shopCampaigns.list()));

adminFinanceRouter.get(
  '/shop-campaigns.csv',
  ...admin,
  asyncHandler(async (req, res) => {
    const { csv, count } = await shopCampaigns.listCsv();
    logger.info('shop campaign balances exported', { adminId: req.admin.id, rows: count });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="cpse-shop-campaign-balances.csv"');
    res.send(csv);
  }),
);

const storeParams = z.object({ storeId: z.string().uuid() }).strict();

adminFinanceRouter.get(
  '/shop-campaigns/:storeId', requireAuth, validate({ params: storeParams }), requireAdmin, requirePermission('reconciliation.view'),
  respond(async (req) => shopCampaigns.statement(req.params.storeId)),
);

adminFinanceRouter.post(
  '/shop-campaigns/:storeId/settlements',
  writeLimiter, requireAuth, validate({ params: storeParams }), requireAdmin, requirePermission('payouts.manage'),
  validate({
    body: z
      .object({
        kind: z.enum(['collected', 'waived', 'credit_paid', 'correction']),
        correctsId: z.string().uuid().optional(),
        amountPaise: z.number().int().min(1).max(1_000_000_000),
        reference: z.string().trim().min(1).max(100).optional(),
        note: z.string().trim().min(1).max(300).optional(),
        idempotencyKey: z.string().trim().min(8).max(100),
      })
      .strict()
      .refine((b) => !['collected', 'credit_paid'].includes(b.kind) || b.reference, { message: 'Give the payment reference (UTR or receipt number).', path: ['reference'] })
      .refine((b) => !['waived', 'correction'].includes(b.kind) || b.note, { message: 'Say why.', path: ['note'] })
      .refine((b) => (b.kind === 'correction') === Boolean(b.correctsId), { message: 'A correction names the entry it corrects, and only a correction does.', path: ['correctsId'] }),
  }),
  respond(async (req) => shopCampaigns.settle(req.admin, req.params.storeId, req.body), { created: true }),
);
