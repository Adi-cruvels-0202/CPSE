import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { authLimiter, writeLimiter } from '../../middleware/rateLimit.js';
import { requireAuth, requireCustomer } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission } from '../../middleware/requireAdmin.js';
import { asyncHandler } from '../../lib/asyncHandler.js';
import { AppError } from '../../lib/errors.js';
import { receiveDocument, signedDocumentUrl } from '../../lib/documentUpload.js';
import { respond, respondPage, pageQuery, uuid, ownStore } from '../../lib/merchantRoute.js';
import { loginSchema } from '../auth/auth.schemas.js';
import * as delivery from './delivery.service.js';
import * as preference from './preference.service.js';
import * as riders from './rider.service.js';
import * as deliveryAdmin from './deliveryAdmin.service.js';
import * as incentives from './incentives.service.js';
import * as statements from './statements.service.js';
import * as reports from './deliveryReports.service.js';
import { logger } from '../../lib/logger.js';

/**
 * The delivery network (migration 0054).
 *
 *   /merchant/stores/:storeId/orders/:orderId/delivery   request, see, cancel
 *   /orders/:orderId/delivery                            customer tracking
 *   /rider/...                                           the rider app
 *   /delivery/webhooks/:provider                         partner status updates
 *   /admin/delivery/..., /admin/riders/...               operations
 */

const orderParams = z.object({ storeId: uuid('store'), orderId: uuid('order') }).strict();
const reason = (what) => z.string().trim().min(3, `Say why ${what} (3 characters or more).`).max(300);
const phone = z.string().trim().regex(/^\+?[0-9]{10,13}$/, 'A 10-digit mobile number.');
const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

// ── Merchant ────────────────────────────────────────────────────────────────

export const merchantDeliveryRouter = Router();

merchantDeliveryRouter.get('/:storeId/delivery-preference', ...ownStore(), respond(async (req) => preference.view(req.store)));

merchantDeliveryRouter.put(
  '/:storeId/delivery-preference',
  ...ownStore({ body: z.object({ preference: z.enum(preference.PREFERENCES) }).strict(), write: true }),
  respond(async (req) => preference.save(req.store, req.body)),
);

merchantDeliveryRouter.get(
  '/:storeId/orders/:orderId/delivery',
  ...ownStore({ params: orderParams }),
  respond(async (req) => delivery.merchantDelivery(req.store, req.params.orderId)),
);

merchantDeliveryRouter.get(
  '/:storeId/orders/:orderId/delivery/proof-photo',
  ...ownStore({ params: orderParams }),
  respond(async (req) => delivery.merchantProofPhoto(req.store, req.params.orderId)),
);

merchantDeliveryRouter.post(
  '/:storeId/orders/:orderId/delivery',
  ...ownStore({ params: orderParams, write: true }),
  respond(async (req) => delivery.requestDelivery(req.store, req.params.orderId)),
);

merchantDeliveryRouter.post(
  '/:storeId/orders/:orderId/delivery/cancel',
  ...ownStore({ params: orderParams, body: z.object({ reason: reason('you are cancelling the delivery') }).strict(), write: true }),
  respond(async (req) => delivery.merchantCancel(req.store, req.params.orderId, req.body)),
);

// ── Customer ────────────────────────────────────────────────────────────────

export const customerDeliveryRouter = Router();
const [, refuseShopAccount] = requireCustomer;

customerDeliveryRouter.get(
  '/:orderId/delivery',
  requireAuth,
  validate({ params: z.object({ orderId: uuid('order') }).strict() }),
  refuseShopAccount,
  respond(async (req) => delivery.customerDelivery(req.customer.id, req.params.orderId)),
);

customerDeliveryRouter.get(
  '/:orderId/delivery/proof-photo',
  requireAuth,
  validate({ params: z.object({ orderId: uuid('order') }).strict() }),
  refuseShopAccount,
  respond(async (req) => delivery.customerProofPhoto(req.customer.id, req.params.orderId)),
);

// ── Partner webhooks ────────────────────────────────────────────────────────

export const deliveryWebhooksRouter = Router();

deliveryWebhooksRouter.post(
  '/webhooks/:provider',
  validate({ params: z.object({ provider: z.enum(['rapido', 'uber_direct']) }).strict() }),
  respond(async (req) =>
    delivery.handleWebhook(req.params.provider, { rawBody: req.rawBody ?? '', headers: req.headers, body: req.body }),
  ),
);

// ── Rider app ───────────────────────────────────────────────────────────────

export const riderRouter = Router();

/** Signed in, not a shop account, and a rider (any status; actions check approval). */
const requireRider = asyncHandler(async (req, res, next) => {
  const row = await riders.loadRider(req.authUser.id);
  if (!row) return next(new AppError(403, 'NOT_A_RIDER', 'This account is not a CPSE rider. Apply first.'));
  req.rider = row;
  return next();
});
// Shop accounts are refused first, then ids are checked, then the rider row.
const rider = (params) => [requireAuth, refuseShopAccount, ...(params ? [validate({ params })] : []), requireRider];
const approved = (req, res, next) =>
  req.rider.status === 'approved' ? next() : next(new AppError(403, 'RIDER_NOT_APPROVED', 'Your rider account is not approved yet.'));

const riderProfile = {
  fullName: z.string().trim().min(2).max(120),
  phone,
  vehicleType: z.enum(riders.VEHICLES),
  vehicleNumber: z.string().trim().max(20).optional(),
};

riderRouter.post(
  '/auth/register',
  authLimiter,
  validate({ body: z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(8).max(72), ...riderProfile }).strict() }),
  respond(async (req) => riders.registerRider(req.body), { created: true }),
);

riderRouter.post('/auth/login', authLimiter, validate({ body: loginSchema }), respond(async (req) => riders.login(req.body)));

riderRouter.post(
  '/auth/apply',
  writeLimiter,
  ...requireCustomer,
  validate({ body: z.object(riderProfile).strict() }),
  respond(async (req) => riders.applyExisting(req.customer, req.body), { created: true }),
);

riderRouter.get('/me', ...rider(), respond(async (req) => riders.me(req.rider)));

riderRouter.patch(
  '/me',
  writeLimiter,
  ...rider(),
  validate({
    body: z.object({
      fullName: riderProfile.fullName.optional(), phone: phone.optional(), vehicleType: riderProfile.vehicleType.optional(),
      vehicleNumber: z.string().trim().max(20).nullable().optional(),
      emergencyContactName: z.string().trim().max(120).nullable().optional(), emergencyContactPhone: phone.nullable().optional(),
    }).strict().refine((v) => Object.keys(v).length > 0, { message: 'Send at least one change.' }),
  }),
  respond(async (req) => riders.updateProfile(req.rider, req.body)),
);

riderRouter.post(
  '/me/documents/:docType',
  writeLimiter,
  ...rider(z.object({ docType: z.enum(riders.DOC_TYPES) }).strict()),
  receiveDocument,
  respond(async (req) => riders.uploadDocument(req.rider, req.params.docType, req.file), { created: true }),
);

riderRouter.post(
  '/availability',
  writeLimiter,
  ...rider(),
  validate({ body: z.object({ online: z.boolean(), lat: lat.optional(), lng: lng.optional() }).strict() }),
  respond(async (req) => riders.setAvailability(req.rider, req.body)),
);

riderRouter.get('/offers', ...rider(), approved, respond(async (req) => riders.offers(req.rider)));

const offerParams = z.object({ assignmentId: uuid('offer') }).strict();
riderRouter.post(
  '/offers/:assignmentId/accept',
  writeLimiter,
  ...rider(offerParams),
  approved,
  respond(async (req) => {
    const row = await delivery.acceptOffer(req.rider, req.params.assignmentId);
    return { delivery: await delivery.riderView(row) };
  }),
);
riderRouter.post(
  '/offers/:assignmentId/reject',
  writeLimiter,
  ...rider(offerParams),
  respond(async (req) => {
    await delivery.rejectOffer(req.rider, req.params.assignmentId);
    return { declined: true };
  }),
);

riderRouter.get(
  '/deliveries',
  ...rider(),
  validate({ query: pageQuery({ scope: z.enum(['active', 'history']).default('active') }, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { deliveries, total } = await riders.deliveries(req.rider, req.query);
    return { data: { deliveries }, total };
  }),
);

const deliveryParams = z.object({ requestId: uuid('delivery') }).strict();
riderRouter.get('/deliveries/:requestId', ...rider(deliveryParams), respond(async (req) => riders.oneDelivery(req.rider, req.params.requestId)));

const otpBody = z.object({ otp: z.string().trim().regex(/^[0-9]{4}$/, 'The 4-digit code.') }).strict();
riderRouter.post(
  '/deliveries/:requestId/picked-up',
  writeLimiter,
  ...rider(deliveryParams),
  validate({ body: otpBody }),
  respond(async (req) => ({ delivery: await delivery.riderView(await delivery.pickedUp(req.rider, req.params.requestId, req.body)) })),
);
riderRouter.post(
  '/deliveries/:requestId/proof-photo',
  writeLimiter,
  ...rider(deliveryParams),
  receiveDocument,
  respond(async (req) => ({ delivery: await delivery.riderView(await delivery.uploadProofPhoto(req.rider, req.params.requestId, req.file)) }), { created: true }),
);
riderRouter.post(
  '/deliveries/:requestId/delivered',
  writeLimiter,
  ...rider(deliveryParams),
  validate({ body: otpBody }),
  respond(async (req) => ({ delivery: await delivery.riderView(await delivery.delivered(req.rider, req.params.requestId, req.body)) })),
);
riderRouter.post(
  '/deliveries/:requestId/cannot-deliver',
  writeLimiter,
  ...rider(deliveryParams),
  validate({ body: z.object({ reason: reason('you cannot deliver it') }).strict() }),
  respond(async (req) => {
    const row = await delivery.riderCannotDeliver(req.rider, req.params.requestId, req.body);
    return { released: true, status: row?.status ?? null };
  }),
);

riderRouter.get(
  '/earnings',
  ...rider(),
  validate({ query: pageQuery({}, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { total, ...data } = await riders.earnings(req.rider.id, req.query);
    return { data, total };
  }),
);

riderRouter.get('/statements', ...rider(), respond(async (req) => statements.forRider(req.rider.id)));

riderRouter.get('/incentives', ...rider(), respond(async (req) => incentives.riderToday(req.rider.id)));

// ── Admin: delivery ─────────────────────────────────────────────────────────

export const adminDeliveryRouter = Router();
const admin = [requireAuth, requireAdmin];
const may = (permission) => requirePermission(permission);

adminDeliveryRouter.get('/settings', ...admin, may('delivery.view'), respond(async () => ({ settings: await delivery.settings() })));
adminDeliveryRouter.put(
  '/settings',
  writeLimiter,
  ...admin,
  may('delivery.manage'),
  validate({
    body: z.object({
      isActive: z.boolean().optional(),
      selection: z.enum(['own_fleet_first', 'cheapest', 'fastest']).optional(),
      offerTimeoutSeconds: z.number().int().min(15).max(600).optional(),
      maxOfferAttempts: z.number().int().min(1).max(20).optional(),
      searchRadiusKm: z.number().positive().max(50).optional(),
      avgSpeedKmph: z.number().min(5).max(80).optional(),
      riderBasePaise: z.number().int().min(0).max(1_000_000).optional(),
      riderPerKmPaise: z.number().int().min(0).max(100_000).optional(),
      riderCancelPaise: z.number().int().min(0).max(1_000_000).optional(),
      proofPhotoRequired: z.boolean().optional(),
      maxActiveDeliveries: z.number().int().min(1).max(5).optional(),
    }).strict().refine((v) => Object.keys(v).length > 0, { message: 'Send at least one setting.' }),
  }),
  respond(async (req) => deliveryAdmin.updateSettings(req.admin, req.body)),
);

// Rider bonuses (migration 0059).
const time = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, 'A time like 19:00.');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2026-12-31.');
const ruleFields = {
  name: z.string().trim().min(2).max(80),
  amountPaise: z.number().int().min(1).max(100_000),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  startTime: time.nullable(),
  endTime: time.nullable(),
  targetDeliveries: z.number().int().min(1).max(100).nullable(),
  zoneId: uuid('zone').nullable(),
  startsOn: day,
  endsOn: day.nullable(),
  isActive: z.boolean(),
};
const ruleParams = z.object({ ruleId: uuid('bonus') }).strict();
const newRule = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('peak'), name: ruleFields.name, amountPaise: ruleFields.amountPaise,
    daysOfWeek: ruleFields.daysOfWeek.optional(), startTime: time, endTime: time,
    zoneId: ruleFields.zoneId.optional(), startsOn: day.optional(), endsOn: ruleFields.endsOn.optional(), isActive: z.boolean().optional(),
  }).strict().refine((v) => v.endTime > v.startTime, { message: 'The end time must be after the start time, on the same day.', path: ['endTime'] }),
  z.object({
    kind: z.literal('daily_target'), name: ruleFields.name, amountPaise: ruleFields.amountPaise,
    daysOfWeek: ruleFields.daysOfWeek.optional(), targetDeliveries: z.number().int().min(1).max(100),
    zoneId: ruleFields.zoneId.optional(), startsOn: day.optional(), endsOn: ruleFields.endsOn.optional(), isActive: z.boolean().optional(),
  }).strict(),
]);

adminDeliveryRouter.get('/incentives', ...admin, may('delivery.view'), respond(async () => incentives.listRules()));
adminDeliveryRouter.post(
  '/incentives',
  writeLimiter,
  ...admin,
  may('delivery.manage'),
  validate({ body: newRule }),
  respond(async (req) => incentives.createRule(req.admin, req.body), { created: true }),
);
adminDeliveryRouter.patch(
  '/incentives/:ruleId',
  writeLimiter,
  requireAuth,
  validate({ params: ruleParams }),
  requireAdmin,
  may('delivery.manage'),
  validate({
    body: z.object(Object.fromEntries(Object.entries(ruleFields).map(([k, v]) => [k, v.optional()]))).strict()
      .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one change.' }),
  }),
  respond(async (req) => incentives.updateRule(req.admin, req.params.ruleId, req.body)),
);

// Reports (spec §1.8): India dates, at most 92 days; zoneId 'none' = outside every zone.
const reportQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2026-12-01.'),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2026-12-31.'),
  provider: z.enum(['own_fleet', 'rapido', 'uber_direct']).optional(),
  zoneId: z.union([uuid('zone'), z.literal('none')]).optional(),
}).strict();

adminDeliveryRouter.get(
  '/reports', ...admin, may('delivery.view'), validate({ query: reportQuery }),
  respond(async (req) => reports.report(req.query, { money: req.admin.permissions.includes('delivery.reports') })),
);
adminDeliveryRouter.get(
  '/reports/export',
  ...admin,
  may('delivery.reports'),
  validate({ query: reportQuery }),
  asyncHandler(async (req, res) => {
    const { csv, count, truncated } = await reports.exportCsv(req.query);
    // Who took which rows out (no customer details are in the file).
    logger.info('delivery report exported', { adminId: req.admin.id, ...req.query, rows: count, truncated });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="cpse-deliveries-${req.query.from}-to-${req.query.to}.csv"`);
    if (truncated) res.setHeader('X-Report-Truncated', 'true');
    res.send(csv);
  }),
);

adminDeliveryRouter.get('/summary', ...admin, may('delivery.view'), respond(async () => deliveryAdmin.summary()));
adminDeliveryRouter.get('/providers', ...admin, may('delivery.view'), respond(async () => deliveryAdmin.listProviders()));
adminDeliveryRouter.patch(
  '/providers',
  writeLimiter,
  ...admin,
  may('delivery.manage'),
  validate({
    body: z.object({
      code: z.enum(['own_fleet', 'rapido', 'uber_direct']),
      isEnabled: z.boolean().optional(), priority: z.number().int().min(1).max(100).optional(),
      maxCostPaise: z.number().int().positive().max(10_000_000).nullable().optional(), maxEtaMinutes: z.number().int().positive().max(600).nullable().optional(),
    }).strict().refine((v) => Object.keys(v).length > 1, { message: 'Send at least one change.' }),
  }),
  respond(async (req) => {
    const { code, ...changes } = req.body;
    return deliveryAdmin.updateProvider(req.admin, code, changes);
  }),
);

const zoneBody = z.object({
  name: z.string().trim().min(2).max(80), city: z.string().trim().max(80).nullable().optional(),
  centreLat: lat, centreLng: lng, radiusKm: z.number().positive().max(100), isActive: z.boolean().optional(),
}).strict();
adminDeliveryRouter.get('/zones', ...admin, may('delivery.view'), respond(async () => deliveryAdmin.listZones()));
adminDeliveryRouter.post('/zones', writeLimiter, ...admin, may('delivery.manage'), validate({ body: zoneBody }), respond(async (req) => deliveryAdmin.saveZone(req.admin, null, req.body), { created: true }));
adminDeliveryRouter.put(
  '/zones/:zoneId',
  writeLimiter,
  requireAuth,
  validate({ params: z.object({ zoneId: uuid('zone') }).strict() }),
  requireAdmin,
  may('delivery.manage'),
  validate({ body: zoneBody }),
  respond(async (req) => deliveryAdmin.saveZone(req.admin, req.params.zoneId, req.body)),
);

adminDeliveryRouter.get(
  '/requests',
  ...admin,
  may('delivery.view'),
  validate({ query: pageQuery({ status: z.enum(['open', 'requested', 'searching', 'assigned', 'picked_up', 'in_transit', 'delivered', 'cancelled', 'failed']).optional() }, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { deliveries, total } = await deliveryAdmin.listRequests(req.query);
    return { data: { deliveries }, total };
  }),
);

const requestParams = z.object({ requestId: uuid('delivery') }).strict();
adminDeliveryRouter.get(
  '/requests/:requestId',
  requireAuth, validate({ params: requestParams }), requireAdmin, may('delivery.view'),
  respond(async (req) => deliveryAdmin.requestDetail(req.params.requestId)),
);
adminDeliveryRouter.get(
  '/requests/:requestId/proof-photo',
  requireAuth, validate({ params: requestParams }), requireAdmin, may('delivery.view'),
  respond(async (req) => delivery.adminProofPhoto(req.params.requestId)),
);
adminDeliveryRouter.post(
  '/requests/:requestId/assign',
  writeLimiter, requireAuth, validate({ params: requestParams }), requireAdmin, may('delivery.manage'),
  validate({ body: z.object({ riderId: uuid('rider') }).strict() }),
  respond(async (req) => {
    await riders.adminAssign(req.admin, req.params.requestId, req.body.riderId);
    return deliveryAdmin.requestDetail(req.params.requestId);
  }),
);
adminDeliveryRouter.post(
  '/requests/:requestId/cancel',
  writeLimiter, requireAuth, validate({ params: requestParams }), requireAdmin, may('delivery.manage'),
  validate({ body: z.object({ reason: reason('you are cancelling it') }).strict() }),
  respond(async (req) => {
    const row = await delivery.adminCancel(req.admin, req.params.requestId, req.body);
    const { recordAdminAction } = await import('../admin/adminLog.js');
    await recordAdminAction(req.admin, { action: 'delivery_cancelled', targetType: 'delivery', targetId: row.id, reason: req.body.reason });
    return deliveryAdmin.requestDetail(req.params.requestId);
  }),
);

// ── Admin: riders ───────────────────────────────────────────────────────────

export const adminRidersRouter = Router();

adminRidersRouter.get(
  '/',
  ...admin,
  may('delivery.view'),
  validate({ query: pageQuery({ status: z.enum(['applied', 'approved', 'rejected', 'suspended']).optional(), search: z.string().trim().max(80).optional() }, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { riders: list, total } = await riders.listRiders(req.query);
    return { data: { riders: list }, total };
  }),
);

// Weekly statements (migration 0068). Before /:riderId, which would read "statements" as an id.
const week = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2026-12-21.')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Not a real date.');
adminRidersRouter.get(
  '/statements',
  ...admin,
  may('payouts.manage'),
  validate({ query: pageQuery({ week: week.optional() }, { maxLimit: 100 }) }),
  respondPage(async (req) => statements.list(req.query)),
);

const riderParams = z.object({ riderId: uuid('rider') }).strict();

adminRidersRouter.get(
  '/:riderId/statement',
  requireAuth, validate({ params: riderParams }), requireAdmin, may('payouts.manage'),
  validate({ query: z.object({ week: week.optional() }).strict() }),
  respond(async (req) => statements.detail(req.params.riderId, req.query)),
);
adminRidersRouter.post(
  '/:riderId/statement/paid',
  writeLimiter, requireAuth, validate({ params: riderParams }), requireAdmin, may('payouts.manage'),
  validate({
    body: z.object({
      week, amountPaise: z.number().int().positive().max(1_000_000_000),
      reference: z.string().trim().min(3).max(120), note: z.string().trim().max(300).optional(),
    }).strict(),
  }),
  respond(async (req) => statements.markPaid(req.admin, req.params.riderId, req.body), { created: true }),
);
adminRidersRouter.get('/:riderId', requireAuth, validate({ params: riderParams }), requireAdmin, may('delivery.view'), respond(async (req) => riders.riderDetail(req.params.riderId)));

adminRidersRouter.get(
  '/:riderId/documents/:documentId/url',
  requireAuth,
  validate({ params: z.object({ riderId: uuid('rider'), documentId: uuid('document') }).strict() }),
  requireAdmin,
  may('riders.manage'),
  respond(async (req) => signedDocumentUrl(await riders.documentPath(req.params.riderId, req.params.documentId))),
);

for (const decision of ['approve', 'reject', 'suspend', 'reinstate']) {
  adminRidersRouter.post(
    `/:riderId/${decision}`,
    writeLimiter, requireAuth, validate({ params: riderParams }), requireAdmin, may('riders.manage'),
    validate({ body: z.object({ reason: decision === 'approve' ? z.string().trim().max(300).optional() : reason('') }).strict() }),
    respond(async (req) => riders.decide(req.admin, req.params.riderId, decision, req.body)),
  );
}

adminRidersRouter.post(
  '/:riderId/payouts',
  writeLimiter, requireAuth, validate({ params: riderParams }), requireAdmin, may('payouts.manage'),
  validate({ body: z.object({ reference: z.string().trim().min(3).max(120), note: z.string().trim().max(300).optional() }).strict() }),
  respond(async (req) => riders.recordPayout(req.admin, req.params.riderId, req.body), { created: true }),
);

// A correction to a rider's pay (migration 0059): a signed line with a reason; `key` makes a retry harmless.
adminRidersRouter.post(
  '/:riderId/adjustments',
  writeLimiter, requireAuth, validate({ params: riderParams }), requireAdmin, may('payouts.manage'),
  validate({
    body: z.object({
      amountPaise: z.number().int().min(-10_000_000).max(10_000_000).refine((v) => v !== 0, 'Enter an amount other than zero.'),
      note: z.string().trim().min(3).max(300),
      key: z.string().trim().min(8).max(80),
    }).strict(),
  }),
  respond(async (req) => riders.adjustEarnings(req.admin, req.params.riderId, req.body), { created: true }),
);

