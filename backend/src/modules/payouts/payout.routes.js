import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { notFound } from '../../lib/errors.js';
import { sendSuccess } from '../../lib/response.js';
import { asyncHandler } from '../../lib/asyncHandler.js';
import { ownStore, pageQuery, respond, respondPage, storeIdParams, uuid } from '../../lib/merchantRoute.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireAdmin, requirePermission } from '../../middleware/requireAdmin.js';
import { webhookLimiter, writeLimiter } from '../../middleware/rateLimit.js';
import { webhookHeaders } from './providers/razorpayx.provider.js';
import * as payouts from './payout.service.js';
import { handleWebhook } from './payoutRun.service.js';

// ── RazorpayX → CPSE. No session: the signature over the raw body is the authentication. ──
export const payoutWebhookRouter = Router();
payoutWebhookRouter.post(
  '/webhook/razorpayx',
  webhookLimiter,
  validate({ body: z.object({ event: z.string().trim().min(1).max(100) }).passthrough() }),
  asyncHandler(async (req, res) => {
    if (!env.RAZORPAYX_WEBHOOK_SECRET) throw notFound('Webhook');
    sendSuccess(res, await handleWebhook({ rawBody: req.rawBody ?? '', signature: req.get(webhookHeaders.signature), eventId: req.get(webhookHeaders.eventId) }));
  }),
);

// ── The shop ────────────────────────────────────────────────────────────────
export const merchantPayoutRouter = Router();

const holderName = z.string().trim().min(3, 'Write the name as on the account.').max(50).regex(/^[A-Za-z0-9 ’'\-_/().&]+$/, 'Use English letters, as on the bank passbook.');
const accountBody = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('bank'), holderName,
    accountNumber: z.string().trim().regex(/^\d{8,18}$/, 'An account number is 8 to 18 digits.'),
    ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'An IFSC looks like HDFC0000053.'),
  }).strict(),
  z.object({
    kind: z.literal('upi'), holderName,
    vpa: z.string().trim().regex(/^[A-Za-z0-9.-]{2,60}@[A-Za-z0-9]{2,30}$/, 'A UPI ID looks like name@bank.'),
  }).strict(),
]);

merchantPayoutRouter.get('/:storeId/payouts/summary', ...ownStore(), respond(async (req) => payouts.summary(req.store)));
merchantPayoutRouter.get(
  '/:storeId/payouts/statement',
  ...ownStore({ query: pageQuery({}, { maxLimit: 100 }) }),
  respondPage(async (req) => {
    const { total, ...data } = await payouts.statement(req.store.id, req.query);
    return { data, total };
  }),
);
merchantPayoutRouter.get(
  '/:storeId/payouts',
  ...ownStore({ query: pageQuery({}, { maxLimit: 50 }) }),
  respondPage(async (req) => {
    const { total, ...data } = await payouts.listForStore(req.store, req.query);
    return { data, total };
  }),
);
merchantPayoutRouter.put(
  '/:storeId/payouts/account',
  ...ownStore({ params: storeIdParams(), body: accountBody, write: true }),
  respond(async (req) => payouts.saveAccount(req.store, req.merchant, req.body)),
);

// ── Admin ───────────────────────────────────────────────────────────────────
export const adminPayoutsRouter = Router();
const may = requirePermission('payouts.manage');
const reason = z.string().trim().min(3, 'Say why (3 characters or more).').max(300);
const commission = z.number().int().min(0).max(5000);
const write = (params, body) => [writeLimiter, requireAuth, validate({ params }), requireAdmin, may, validate({ body })];
const none = z.object({}).strict();
const shopParams = z.object({ storeId: uuid('store') }).strict();
const accountParams = z.object({ accountId: uuid('account') }).strict();
const paged = (run) =>
  respondPage(async (req) => {
    const { total, ...data } = await run(req);
    return { data, total };
  });

adminPayoutsRouter.get('/overview', requireAuth, requireAdmin, may, respond(async () => payouts.overview()));
adminPayoutsRouter.put(
  '/settings',
  ...write(none, z.object({
    isEnabled: z.boolean(), commissionBps: commission, commissionTaxBps: commission, holdDays: z.number().int().min(0).max(30), minPayoutPaise: z.number().int().min(100).max(10_000_000),
  }).strict()),
  respond(async (req) => payouts.saveSettings(req.admin, req.body)),
);
adminPayoutsRouter.get(
  '/',
  requireAuth, requireAdmin, may,
  validate({ query: pageQuery({ status: z.enum(['queued', 'processing', 'paid', 'failed', 'reversed']).optional() }, { maxLimit: 50 }) }),
  paged((req) => payouts.listAll(req.query)),
);
adminPayoutsRouter.get(
  '/shops',
  requireAuth, requireAdmin, may,
  validate({ query: pageQuery({ filter: z.enum(['all', 'attention', 'approve', 'due', 'no_account', 'paused']).default('all'), search: z.string().trim().max(80).optional() }, { maxLimit: 50 }) }),
  paged((req) => payouts.shops(req.query)),
);
adminPayoutsRouter.get('/holds', requireAuth, requireAdmin, may, validate({ query: pageQuery({}, { maxLimit: 50 }) }), paged((req) => payouts.holds(req.query)));
adminPayoutsRouter.post(
  '/holds/:orderId/settle',
  ...write(z.object({ orderId: uuid('order') }).strict(), z.object({ note: reason }).strict()),
  respond(async (req) => payouts.settleHold(req.admin, req.params.orderId, req.body)),
);
adminPayoutsRouter.get('/shops/:storeId', requireAuth, validate({ params: shopParams }), requireAdmin, may, respond(async (req) => payouts.shop(req.params.storeId)));
adminPayoutsRouter.put(
  '/shops/:storeId/terms',
  ...write(shopParams, z.object({ commissionBps: commission.nullable(), isPaused: z.boolean(), reason }).strict()),
  respond(async (req) => payouts.saveTerms(req.admin, req.params.storeId, req.body)),
);
adminPayoutsRouter.post(
  '/shops/:storeId/pay',
  ...write(shopParams, z.object({ amountPaise: z.number().int().min(100).max(100_000_000_000) }).strict()),
  respond(async (req) => payouts.payNow(req.admin, req.params.storeId, req.body), { created: true }),
);
adminPayoutsRouter.post(
  '/shops/:storeId/adjustments',
  ...write(shopParams, z.object({
    amountPaise: z.number().int().min(-1_000_000_000).max(1_000_000_000).refine((v) => v !== 0, 'Enter an amount other than zero.'),
    note: reason, key: z.string().trim().min(8).max(80),
  }).strict()),
  respond(async (req) => payouts.adjust(req.admin, req.params.storeId, req.body), { created: true }),
);
adminPayoutsRouter.post('/accounts/:accountId/approve', ...write(accountParams, none), respond(async (req) => payouts.decideAccount(req.admin, req.params.accountId, true)));
adminPayoutsRouter.post(
  '/accounts/:accountId/reject',
  ...write(accountParams, z.object({ reason }).strict()),
  respond(async (req) => payouts.decideAccount(req.admin, req.params.accountId, false, req.body)),
);
adminPayoutsRouter.post(
  '/:payoutId/reviewed',
  ...write(z.object({ payoutId: uuid('payout') }).strict(), z.object({ wasPaid: z.boolean(), note: reason }).strict()),
  respond(async (req) => payouts.markReviewed(req.admin, req.params.payoutId, req.body)),
);
