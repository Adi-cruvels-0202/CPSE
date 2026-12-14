import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission } from '../../middleware/requireAdmin.js';
import { writeLimiter } from '../../middleware/rateLimit.js';
import { respond, respondPage, pageQuery, ownStore } from '../../lib/merchantRoute.js';
import * as google from './google.service.js';

/**
 * Google Maps for shops, Phase 1 (migration 0057).
 *
 *   /merchant/stores/:storeId/google            the guided flow and its status
 *   /merchant/stores/:storeId/google/history    every change, newest first
 *   /admin/google/...                           the switch and every shop's progress
 */

const mapsUrl = z
  .string()
  .trim()
  .max(500)
  .refine(google.isGoogleMapsUrl, 'Paste the link from Google Maps (Share → Copy link), starting with https://.');

const updateBody = z
  .object({
    path: z.enum(google.PATHS).nullable().optional(),
    status: z.enum(google.STATUSES).optional(),
    mapsUrl: mapsUrl.nullable().optional(),
    storefrontLinked: z.boolean().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one change.');

// ── Merchant ────────────────────────────────────────────────────────────────

export const merchantGoogleRouter = Router();

merchantGoogleRouter.get('/:storeId/google', ...ownStore(), respond(async (req) => google.merchantView(req.store)));

merchantGoogleRouter.put(
  '/:storeId/google',
  ...ownStore({ body: updateBody, write: true }),
  respond(async (req) => google.updateMerchant(req.store, req.merchant, req.body)),
);

merchantGoogleRouter.get(
  '/:storeId/google/history',
  ...ownStore({ query: pageQuery({}, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { events, total } = await google.history(req.store, req.query);
    return { data: { events }, total };
  }),
);

// ── Admin ───────────────────────────────────────────────────────────────────

export const adminGoogleRouter = Router();
const admin = [requireAuth, requireAdmin];

adminGoogleRouter.get('/settings', ...admin, requirePermission('google.view'), respond(async () => ({ settings: await google.settings() })));

adminGoogleRouter.put(
  '/settings',
  writeLimiter,
  ...admin,
  requirePermission('google.manage'),
  validate({ body: z.object({ isEnabled: z.boolean() }).strict() }),
  respond(async (req) => google.updateSettings(req.admin, req.body)),
);

adminGoogleRouter.get(
  '/connections',
  ...admin,
  requirePermission('google.view'),
  validate({ query: pageQuery({ status: z.enum(['in_progress', 'pending_verification', 'verified', 'disconnected', 'stalled']).optional() }) }),
  respondPage(async (req) => {
    const { connections, counts, total } = await google.adminList(req.query);
    return { data: { connections, counts }, total };
  }),
);
