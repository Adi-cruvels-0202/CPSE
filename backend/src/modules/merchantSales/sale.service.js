import { createHash } from 'node:crypto';

import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, conflict, internal, notFound, unprocessable } from '../../lib/errors.js';
import { priceLine } from '../../lib/pricing.js';
import { logger } from '../../lib/logger.js';
import { isDefaultVariant } from '../stores/store.service.js';

/**
 * Counter (POS) sales — MERCHANT_API.md, P1 endpoints; MERCHANT_RULES §8.
 * `store` is the caller's own store (requireStoreOwner).
 *
 * Priced by the same engine as an online order — tax per line, on top (D-4) —
 * and written by one SQL function (migration 0033) that sells only what is
 * AVAILABLE, so a counter sale never takes stock an online order holds (X-6).
 */

const SALE_COLUMNS = `
  id, store_id, invoice_number, payment_method, customer_name, customer_phone, notes,
  subtotal_paise, discount_paise, tax_paise, total_paise, performed_by, created_at
`;

/** Migration 0069 adds what was paid and what is owed. Until it is applied every bill is paid in full. */
const PAID_COLUMNS = `${SALE_COLUMNS.trimEnd()}, paid_paise, balance_paise`;
const NOT_THERE = new Set(['42703', '42P01', '42883', 'PGRST202', 'PGRST204', 'PGRST205']);
const notReady = () => new AppError(409, 'NOT_READY', 'Part payments and typed-in items need database update 0069. Ask CPSE to apply it.');
const MAX_BILL_PAISE = 2_147_483_647;

/** Runs a read with the paid columns, or without them on a database that has none yet. */
async function readSales(query) {
  const result = await query(PAID_COLUMNS);
  return result.error && NOT_THERE.has(result.error.code) ? query(SALE_COLUMNS) : result;
}

const toSaleItem = (row) => ({
  id: row.id,
  productId: row.product_id ?? null,
  variantId: row.variant_id ?? null,
  productName: row.product_name,
  variantName: row.variant_name ?? null,
  sku: row.sku ?? null,
  quantity: row.quantity,
  unitPricePaise: row.unit_price_paise,
  lineSubtotalPaise: row.unit_price_paise * row.quantity,
  taxPercent: Number(row.tax_percent ?? 0),
  taxPaise: row.tax_paise,
  lineTotalPaise: row.line_total_paise,
});

function toSale(row, items = null, itemCount = null, payments = null) {
  const paidPaise = row.paid_paise ?? row.total_paise;
  const balancePaise = row.total_paise - paidPaise;
  return {
    id: row.id,
    invoiceNumber: row.invoice_number,
    paymentMethod: row.payment_method,
    customerName: row.customer_name ?? null,
    customerPhone: row.customer_phone ?? null,
    notes: row.notes ?? null,
    totals: {
      subtotalPaise: row.subtotal_paise,
      discountPaise: row.discount_paise,
      taxPaise: row.tax_paise,
      totalPaise: row.total_paise,
    },
    payment: { status: balancePaise === 0 ? 'paid' : paidPaise > 0 ? 'part_paid' : 'unpaid', paidPaise, balancePaise },
    ...(payments ? { payments: payments.map((p) => ({ id: p.id, amountPaise: p.amount_paise, paymentMethod: p.payment_method, reversesId: p.reverses_id, at: p.created_at })) } : {}),
    itemCount: items ? items.length : itemCount,
    ...(items ? { items: items.map(toSaleItem) } : {}),
    createdAt: row.created_at,
  };
}

/** The store's own variants for these ids, with their products — anything else is a 404. */
async function loadVariants(store, variantIds) {
  if (variantIds.length === 0) return new Map();
  const { data: variants, error } = await supabaseAdmin
    .from('product_variants')
    .select('id, product_id, name, sku, price_paise, store_id')
    .in('id', variantIds)
    .eq('store_id', store.id);
  if (error) throw internal('Could not load the items.');
  if ((variants ?? []).length !== variantIds.length) throw notFound('Product variant');

  const productIds = [...new Set(variants.map((variant) => variant.product_id))];
  const { data: products, error: productError } = await supabaseAdmin
    .from('products')
    .select('id, name, tax_percent')
    .in('id', productIds);
  if (productError) throw internal('Could not load the items.');

  const byId = new Map((products ?? []).map((product) => [product.id, product]));
  return new Map(variants.map((variant) => [variant.id, { variant, product: byId.get(variant.product_id) }]));
}

function translateSaleError(error) {
  const message = error?.message ?? '';
  if (message.includes('INSUFFICIENT_STOCK:')) {
    const detail = message.slice(message.indexOf('INSUFFICIENT_STOCK:') + 'INSUFFICIENT_STOCK:'.length).split('\n')[0];
    const cut = detail.lastIndexOf(':');
    const productName = detail.slice(0, cut);
    const availableQuantity = Number(detail.slice(cut + 1));
    return unprocessable(
      'INSUFFICIENT_STOCK',
      `Only ${availableQuantity} of ${productName} can be sold — the rest is held for online orders.`,
      { productName, availableQuantity },
    );
  }
  if (message.includes('VARIANT_NOT_FOUND')) return notFound('Product variant');
  if (error?.code === '23505' && message.includes('idempotency')) {
    return conflict('This sale has already been recorded.');
  }
  logger.error('create_sale failed', { code: error?.code, message });
  return internal('Could not record the sale.');
}

/** What was asked for, without the total the till showed: that is only a check. */
function requestHash({ expectedTotalPaise: _shown, ...bill }) {
  return createHash('sha256').update(JSON.stringify(bill)).digest('hex');
}

/**
 * The sale already recorded under this key, or null. Looked up before anything
 * is priced: a retry after a lost answer must find its bill even if a price or
 * the stock has changed since. The same key with a different bill is refused.
 */
async function findReplay(store, key, hash) {
  if (!key) return null;
  const find = (columns) => supabaseAdmin.from('sales').select(columns).eq('store_id', store.id).eq('idempotency_key', key).maybeSingle();
  let { data, error } = await find('id, request_hash');
  if (error && NOT_THERE.has(error.code)) ({ data, error } = await find('id'));
  if (error) throw internal('Could not record the sale.');
  if (!data) return null;
  if (data.request_hash && data.request_hash !== hash) {
    throw new AppError(409, 'BILL_ALREADY_SAVED', 'This bill was already saved before it was changed. Check the saved bill, and add anything missing on a new one.', { saleId: data.id });
  }
  return getSale(store, data.id);
}

/** `POST …/sales` — answers `{ sale, replayed }`; a replayed key returns the first sale. */
export async function createSale(store, merchant, input, { idempotencyKey = null } = {}) {
  const hash = requestHash(input);
  const earlier = await findReplay(store, idempotencyKey, hash);
  if (earlier) return { sale: earlier, replayed: true };

  const found = await loadVariants(store, input.items.map((item) => item.variantId).filter(Boolean));

  const lines = input.items.map(({ variantId, quantity, name, pricePaise }) => {
    // Typed in at the till: the shop's own price, tax already in it, no stock behind it.
    if (!variantId) return { variant: null, product: { id: null, name }, ...priceLine(pricePaise, quantity, 0) };
    const { variant, product } = found.get(variantId);
    return {
      variant,
      product,
      ...priceLine(variant.price_paise, quantity, product.tax_percent),
    };
  });

  const subtotalPaise = lines.reduce((sum, line) => sum + line.lineSubtotalPaise, 0);
  const taxPaise = lines.reduce((sum, line) => sum + line.taxPaise, 0);

  // MERCHANT_RULES X-4: refused, not clamped into a free sale.
  if (input.discountPaise > subtotalPaise + taxPaise) {
    throw unprocessable('DISCOUNT_TOO_LARGE', 'The discount is larger than the bill.', {
      maxDiscountPaise: subtotalPaise + taxPaise,
    });
  }

  const totalPaise = subtotalPaise - input.discountPaise + taxPaise;
  if (subtotalPaise + taxPaise > MAX_BILL_PAISE) throw unprocessable('BILL_TOO_LARGE', 'This bill is too large. Split it into smaller bills.');

  if (input.expectedTotalPaise !== undefined && input.expectedTotalPaise !== totalPaise) {
    throw new AppError(409, 'TOTAL_CHANGED', 'A price has changed since this bill was started. Check the new total before taking the money.', { totalPaise });
  }
  const paidPaise = input.paidPaise ?? totalPaise;
  if (paidPaise > totalPaise) {
    throw unprocessable('PAYMENT_TOO_LARGE', 'The amount received is more than the bill.', { totalPaise });
  }
  if (paidPaise < totalPaise && !input.customerPhone) {
    throw unprocessable('CUSTOMER_REQUIRED', 'Enter the customer’s mobile number, so you know who owes the balance.');
  }

  const payload = {
    store_id: store.id,
    merchant_id: merchant.id,
    idempotency_key: idempotencyKey,
    payment_method: input.paymentMethod,
    customer_name: input.customerName ?? null,
    customer_phone: input.customerPhone ?? null,
    notes: input.notes ?? null,
    subtotal_paise: subtotalPaise,
    discount_paise: input.discountPaise,
    tax_paise: taxPaise,
    total_paise: totalPaise,
    paid_paise: paidPaise,
    request_hash: hash,
    items: lines.map((line) => ({
      product_id: line.product.id,
      variant_id: line.variant?.id ?? null,
      product_name: line.product.name,
      variant_name: !line.variant || isDefaultVariant(line.variant) ? null : line.variant.name,
      sku: line.variant?.sku ?? null,
      quantity: line.quantity,
      unit_price_paise: line.unitPricePaise,
      tax_percent: line.taxPercent,
      tax_paise: line.taxPaise,
      line_total_paise: line.lineTotalPaise,
    })),
  };
  let { data, error } = await supabaseAdmin.rpc('record_counter_sale', { payload });
  if (error && NOT_THERE.has(error.code)) {
    // Before 0069: an ordinary bill, paid in full, still goes through.
    if (paidPaise < totalPaise || lines.some((line) => !line.variant)) throw notReady();
    ({ data, error } = await supabaseAdmin.rpc('create_sale', { payload }));
  }
  if (error) throw translateSaleError(error);

  const result = Array.isArray(data) ? data[0] : data;
  // Two sends of one key at the same moment: the second waited and found the first.
  if (result.replayed) return { sale: await findReplay(store, idempotencyKey, hash), replayed: true };
  return { sale: await getSale(store, result.sale_id), replayed: false };
}

/** `GET …/sales/:saleId` — another store's sale is a 404. */
export async function getSale(store, saleId) {
  const { data: row, error } = await readSales((columns) =>
    supabaseAdmin.from('sales').select(columns).eq('id', saleId).eq('store_id', store.id).maybeSingle());
  if (error) throw internal('Could not load the sale.');
  if (!row) throw notFound('Sale');

  const { data: items, error: itemError } = await supabaseAdmin
    .from('sale_items')
    .select('id, product_id, variant_id, product_name, variant_name, sku, quantity, unit_price_paise, tax_percent, tax_paise, line_total_paise, created_at')
    .eq('sale_id', saleId)
    .order('created_at', { ascending: true });
  if (itemError) throw internal('Could not load the sale.');

  const { data: payments, error: paymentError } = await supabaseAdmin
    .from('sale_payments')
    .select('id, amount_paise, payment_method, reverses_id, created_at')
    .eq('sale_id', saleId)
    .order('created_at', { ascending: true });
  if (paymentError && !NOT_THERE.has(paymentError.code)) throw internal('Could not load the sale.');

  return toSale(row, items ?? [], null, payments ?? []);
}

/** `POST …/sales/:saleId/payments` — the rest of a part-paid bill, or some of it. */
export async function addPayment(store, merchant, saleId, { amountPaise, paymentMethod }, { idempotencyKey }) {
  const { data, error } = await supabaseAdmin.rpc('record_sale_payment', {
    p_store_id: store.id, p_sale_id: saleId, p_amount_paise: amountPaise, p_method: paymentMethod,
    p_key: idempotencyKey, p_recorded_by: merchant.id,
  });
  if (error && NOT_THERE.has(error.code)) throw notReady();
  if (error) throw internal('Could not record the payment.');
  if (data.result === 'not_found') throw notFound('Sale');
  if (data.result === 'key_reused') throw conflict('A different payment was already recorded with this request. Open the bill again and check it.');
  if (data.result === 'nothing_owed') throw conflict('This bill is already paid in full.');
  if (data.result === 'too_much') {
    throw unprocessable('PAYMENT_TOO_LARGE', 'The amount received is more than what is owed.', { balancePaise: data.balance_paise });
  }
  return { sale: await getSale(store, saleId), replayed: data.result === 'replayed' };
}

/** `POST …/payments/:paymentId/reverse` — a payment entered by mistake; the money is owed again. */
export async function reversePayment(store, merchant, saleId, paymentId) {
  const { data, error } = await supabaseAdmin.rpc('reverse_sale_payment', {
    p_store_id: store.id, p_sale_id: saleId, p_payment_id: paymentId, p_recorded_by: merchant.id,
  });
  if (error && NOT_THERE.has(error.code)) throw notReady();
  if (error) throw internal('Could not undo the payment.');
  if (data.result === 'not_found') throw notFound('Payment');
  return getSale(store, saleId);
}

/** `GET …/sales` — newest first. */
export async function listSales(store, { from, to, due, page, limit }) {
  const start = (page - 1) * limit;
  const run = (columns) => {
    let query = supabaseAdmin.from('sales').select(columns, { count: 'exact' }).eq('store_id', store.id);
    if (from) query = query.gte('created_at', new Date(from).toISOString());
    if (to) query = query.lte('created_at', new Date(to).toISOString());
    if (due) query = query.gt('balance_paise', 0);
    return query.order('created_at', { ascending: false }).range(start, start + limit - 1);
  };
  const { data, count, error } = await readSales(run);
  // Before 0069 nothing can be owed.
  if (error && due && NOT_THERE.has(error.code)) return { sales: [], total: 0 };
  if (error) throw internal('Could not load the sales.');

  const rows = data ?? [];
  const counts = new Map();
  if (rows.length > 0) {
    const { data: items, error: itemError } = await supabaseAdmin
      .from('sale_items')
      .select('sale_id')
      .in('sale_id', rows.map((row) => row.id));
    if (itemError) throw internal('Could not load the sales.');
    for (const { sale_id: id } of items ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  return { sales: rows.map((row) => toSale(row, null, counts.get(row.id) ?? 0)), total: count ?? rows.length };
}
