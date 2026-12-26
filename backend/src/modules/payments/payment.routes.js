import { Router } from 'express';
import { validate } from '../../middleware/validate.js';
import { requireCustomer } from '../../middleware/requireAuth.js';
import { webhookLimiter, writeLimiter } from '../../middleware/rateLimit.js';
import * as controller from './payment.controller.js';
import { orderIdParams, verifyPaymentSchema, webhookSchema, razorpayWebhookSchema } from './payment.schemas.js';
import { emptyBody } from '../../lib/schemas.js';

export const paymentRouter = Router();

/** Checklist 7.3. Public: the checkout screen needs it before anything exists. */
paymentRouter.get('/methods', controller.getMethods);

/** Checklist 7.11. No requireCustomer — the gateway authenticates with a signature. */
paymentRouter.post(
  '/webhook',
  webhookLimiter,
  validate({ body: webhookSchema }),
  controller.webhook,
);

/** Razorpay's own address, open whenever its secret is set, so late events still land after a switch back. */
paymentRouter.post(
  '/webhook/razorpay',
  webhookLimiter,
  validate({ body: razorpayWebhookSchema }),
  controller.razorpayWebhook,
);

paymentRouter.post(
  '/:orderId/initiate',
  writeLimiter,
  ...requireCustomer,
  validate({ params: orderIdParams, body: emptyBody }),
  controller.initiate,
);

paymentRouter.post(
  '/:orderId/verify',
  writeLimiter,
  ...requireCustomer,
  validate({ params: orderIdParams, body: verifyPaymentSchema }),
  controller.verify,
);
