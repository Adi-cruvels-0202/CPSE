import { z } from 'zod';

/**
 * A counter sale — MERCHANT_API.md, P1 endpoints; MERCHANT_RULES §8.
 * `.strict()` throughout (D20).
 */

const uuid = (what) => z.string().uuid(`Not a valid ${what}.`);

export const saleParams = z.object({ storeId: uuid('store'), saleId: uuid('sale') }).strict();
export const salePaymentParams = saleParams.extend({ paymentId: uuid('payment') }).strict();

const method = z.enum(['cash', 'upi', 'card', 'other']);
const quantity = z.number().int('Use a whole number.').min(1).max(10_000);
const productLine = z.object({ variantId: uuid('variant'), quantity }).strict();
/** An item with no barcode and no product: its name and price typed at the till. The price is what the customer pays, tax included. */
const typedLine = z
  .object({
    name: z.string().trim().min(1, 'Enter the item’s name.').max(120),
    pricePaise: z.number().int('Use whole paise.').min(1, 'Enter the price.').max(100_000_00),
    quantity,
  })
  .strict();

export const createSaleSchema = z
  .object({
    items: z.array(z.union([productLine, typedLine]))
      .min(1, 'Add at least one item.')
      .max(100, 'At most 100 lines on one sale.')
      .refine((items) => {
        const ids = items.map((item) => item.variantId).filter(Boolean);
        return new Set(ids).size === ids.length;
      }, {
        message: 'Each item once — put the total quantity on one line.',
      }),
    paymentMethod: method,
    // What was received now. Left out = the whole bill.
    paidPaise: z.number().int('Use whole paise.').min(0).optional(),
    // The total the till showed. Never a price: only checked, so money is not taken against an old one.
    expectedTotalPaise: z.number().int('Use whole paise.').min(0).optional(),
    customerName: z.string().trim().min(1).max(120).nullish(),
    customerPhone: z.string().trim().regex(/^\+?[0-9]{7,15}$/, 'Enter a valid phone number.').nullish(),
    // Off the whole bill, never more than it (MERCHANT_RULES X-4).
    discountPaise: z.number().int('Use whole paise.').min(0).default(0),
    notes: z.string().trim().max(500).nullish(),
  })
  .strict();

export const salePaymentSchema = z
  .object({ amountPaise: z.number().int('Use whole paise.').min(1, 'Enter the amount received.').max(2_147_483_647), paymentMethod: method })
  .strict();

export const saleListQuery = z
  .object({
    // Only bills with money still to come.
    due: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
    from: z.string().datetime({ offset: true, message: 'Use an ISO date-time.' }).optional(),
    to: z.string().datetime({ offset: true, message: 'Use an ISO date-time.' }).optional(),
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(20),
  })
  .strict();
