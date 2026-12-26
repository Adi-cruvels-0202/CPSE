import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { writeLimiter } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission } from '../../middleware/requireAdmin.js';
import { respond, respondPage, pageQuery, uuid } from '../../lib/merchantRoute.js';
import * as alerts from './alerts.service.js';

/** /admin/alerts: jobs and partners that keep failing (migration 0065). */
export const adminAlertsRouter = Router();

const alertParams = z.object({ alertId: uuid('alert') }).strict();

adminAlertsRouter.get(
  '/',
  requireAuth,
  requireAdmin,
  requirePermission('alerts.view'),
  validate({ query: pageQuery({ state: z.enum(['open', 'resolved', 'all']).default('open') }, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { total, ...data } = await alerts.list(req.query);
    return { data, total };
  }),
);

adminAlertsRouter.get('/summary', requireAuth, requireAdmin, requirePermission('alerts.view'), respond(async () => alerts.summary()));

adminAlertsRouter.post(
  '/:alertId/acknowledge',
  writeLimiter,
  requireAuth,
  validate({ params: alertParams }),
  requireAdmin,
  requirePermission('alerts.manage'),
  validate({ body: z.object({}).strict() }),
  respond(async (req) => alerts.acknowledge(req.admin, req.params.alertId)),
);

adminAlertsRouter.post(
  '/:alertId/close',
  writeLimiter,
  requireAuth,
  validate({ params: alertParams }),
  requireAdmin,
  requirePermission('alerts.manage'),
  validate({ body: z.object({ reason: z.string().trim().min(3, 'Say why (3 characters or more).').max(300) }).strict() }),
  respond(async (req) => alerts.close(req.admin, req.params.alertId, req.body)),
);
