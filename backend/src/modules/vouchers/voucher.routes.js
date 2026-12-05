import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { writeLimiter } from '../../middleware/rateLimit.js';
import { requireAuth, requireCustomer } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission } from '../../middleware/requireAdmin.js';
import { badRequest } from '../../lib/errors.js';
import { respond, respondPage, pageQuery, uuid } from '../../lib/merchantRoute.js';
import * as vouchers from './voucher.service.js';

/**
 * Brand gift vouchers bought with CPSE coins (migration 0053).
 *
 *   GET  /vouchers                 the catalogue, priced in coins
 *   GET  /me/vouchers              the customer's vouchers (codes once issued)
 *   POST /me/vouchers              buy one (Idempotency-Key header required)
 *   GET  /me/vouchers/:voucherId   one voucher, re-checked if still issuing
 *   /admin/vouchers/...            brands, catalogue sync, orders, summary
 */

export const vouchersRouter = Router();
vouchersRouter.get('/', ...requireCustomer, respond(async (req) => vouchers.catalogue(req.customer.id)));

export const meVouchersRouter = Router();

meVouchersRouter.get(
  '/vouchers',
  ...requireCustomer,
  validate({ query: pageQuery({}, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { vouchers: list, total } = await vouchers.myVouchers(req.customer.id, req.query);
    return { data: { vouchers: list }, total };
  }),
);

meVouchersRouter.post(
  '/vouchers',
  writeLimiter,
  ...requireCustomer,
  validate({
    body: z.object({ brandId: uuid('brand'), valuePaise: z.number().int().positive().max(10_000_000) }).strict(),
  }),
  respond(async (req) => {
    const idempotencyKey = req.get('idempotency-key')?.trim();
    if (!idempotencyKey || idempotencyKey.length > 200) throw badRequest('A request key is required. Please try again.');
    const { voucher } = await vouchers.buy(req.customer, { ...req.body, idempotencyKey });
    return { voucher };
  }, { created: true }),
);

meVouchersRouter.get(
  '/vouchers/:voucherId',
  ...requireCustomer,
  validate({ params: z.object({ voucherId: uuid('voucher') }).strict() }),
  respond(async (req) => vouchers.myVoucher(req.customer.id, req.params.voucherId)),
);

// ── Admin ───────────────────────────────────────────────────────────────────

export const adminVouchersRouter = Router();
const admin = [requireAuth, requireAdmin];
const may = (permission) => requirePermission(permission);

adminVouchersRouter.get('/summary', ...admin, may('rewards.view'), respond(async () => vouchers.voucherSummary()));
adminVouchersRouter.get('/brands', ...admin, may('rewards.view'), respond(async () => vouchers.listBrands()));
adminVouchersRouter.post('/brands/sync', writeLimiter, ...admin, may('vouchers.manage'), respond(async (req) => vouchers.syncCatalogue(req.admin)));

adminVouchersRouter.patch(
  '/brands/:brandId',
  writeLimiter,
  requireAuth,
  validate({ params: z.object({ brandId: uuid('brand') }).strict() }),
  requireAdmin,
  may('vouchers.manage'),
  validate({
    body: z
      .object({
        isActive: z.boolean().optional(),
        sortOrder: z.number().int().min(0).max(10000).optional(),
        denominationsPaise: z.array(z.number().int().positive().max(10_000_000)).min(1).max(20).optional(),
      })
      .strict()
      .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one change.' }),
  }),
  respond(async (req) => vouchers.updateBrand(req.admin, req.params.brandId, req.body)),
);

adminVouchersRouter.get(
  '/orders',
  ...admin,
  may('rewards.view'),
  validate({ query: pageQuery({ status: z.enum(['issuing', 'issued', 'failed']).optional() }, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { orders, total } = await vouchers.listOrders(req.query);
    return { data: { orders }, total };
  }),
);

adminVouchersRouter.post(
  '/orders/:voucherOrderId/check',
  writeLimiter,
  requireAuth,
  validate({ params: z.object({ voucherOrderId: uuid('voucher order') }).strict() }),
  requireAdmin,
  may('vouchers.manage'),
  respond(async (req) => vouchers.checkOrder(req.admin, req.params.voucherOrderId)),
);
