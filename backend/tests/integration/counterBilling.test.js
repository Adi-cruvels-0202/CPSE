/**
 * The counter bill (migration 0069) against real Postgres: typed-in items, part
 * payment and the balance paid later, and the shop's money by cash and UPI.
 */
import { readFileSync } from 'node:fs';

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { database, resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { supabaseAdmin } = await import('../../src/lib/supabase.js');
const { call, expectStatus } = flow;

let shop;
let dal;
let n = 0;
beforeEach(async () => {
  await resetDatabase();
  shop = await flow.openShop();
  dal = await flow.addSimpleProduct(shop, { name: 'Toor Dal', pricePaise: 15000, stock: 10 });
});

const url = (path = '') => `/merchant/stores/${shop.store.id}/sales${path}`;
const key = () => ({ 'Idempotency-Key': `k-${++n}` });
const sell = (body, headers = key()) => call('post', url(), shop.merchant, { items: [{ variantId: dal.variant.id, quantity: 2 }], paymentMethod: 'cash', ...body }, headers);
const pay = (sale, body, headers = key()) => call('post', url(`/${sale.id}/payments`), shop.merchant, body, headers);

describe('the bill', () => {
  it('is paid in full unless told otherwise', async () => {
    const { sale } = expectStatus(await sell(), 201);
    expect(sale.payment).toEqual({ status: 'paid', paidPaise: 30000, balancePaise: 0 });
    expect(sale.payments).toEqual([expect.objectContaining({ amountPaise: 30000, paymentMethod: 'cash' })]);
  });

  it('takes a typed-in item next to a scanned one, and moves stock only for the scanned one', async () => {
    const { sale } = expectStatus(await sell({ items: [{ variantId: dal.variant.id, quantity: 1 }, { name: 'Loose sugar', pricePaise: 4050, quantity: 2 }] }), 201);
    expect(sale.totals.totalPaise).toBe(23100);
    expect(sale.items.find((i) => i.productName === 'Loose sugar')).toMatchObject({ variantId: null, quantity: 2, lineTotalPaise: 8100, taxPaise: 0 });
    expect(await sql(`select on_hand_change from inventory_ledger where movement_type = 'sale'`)).toEqual([{ on_hand_change: -1 }]);
  });

  it('refuses a typed-in item without a price, and an amount above the bill', async () => {
    expect((await sell({ items: [{ name: 'Free thing', pricePaise: 0, quantity: 1 }] })).status).toBe(422);
    const tooMuch = await sell({ paidPaise: 30001 });
    expect([tooMuch.status, tooMuch.body.error.code]).toEqual([422, 'PAYMENT_TOO_LARGE']);
    const huge = await sell({ items: Array.from({ length: 3 }, (_, i) => ({ name: `Item ${i}`, pricePaise: 100_000_00, quantity: 1000 })) });
    expect([huge.status, huge.body.error.code]).toEqual([422, 'BILL_TOO_LARGE']);
    expect(await sql('select 1 from sales')).toEqual([]);
  });
});

describe('part payment', () => {
  it('needs a mobile number', async () => {
    const res = await sell({ paidPaise: 10000 });
    expect([res.status, res.body.error.code]).toEqual([422, 'CUSTOMER_REQUIRED']);
  });

  it('keeps the balance until it is paid, never more than is owed, and a retry pays once', async () => {
    const { sale } = expectStatus(await sell({ paidPaise: 10000, customerPhone: '9800000001' }), 201);
    expect(sale.payment).toEqual({ status: 'part_paid', paidPaise: 10000, balancePaise: 20000 });
    expect(expectStatus(await call('get', url('?due=true'), shop.merchant), 200).sales.map((s) => s.id)).toEqual([sale.id]);

    expect((await pay(sale, { amountPaise: 20001, paymentMethod: 'upi' })).body.error).toMatchObject({ code: 'PAYMENT_TOO_LARGE', details: { balancePaise: 20000 } });
    const once = key();
    expectStatus(await pay(sale, { amountPaise: 5000, paymentMethod: 'upi' }, once), 201);
    const again = expectStatus(await pay(sale, { amountPaise: 5000, paymentMethod: 'upi' }, once), 200);
    expect(again).toMatchObject({ replayed: true, sale: { payment: { balancePaise: 15000 } } });

    const done = expectStatus(await pay(sale, { amountPaise: 15000, paymentMethod: 'cash' }), 201);
    expect(done.sale.payment).toEqual({ status: 'paid', paidPaise: 30000, balancePaise: 0 });
    expect((await pay(sale, { amountPaise: 1, paymentMethod: 'cash' })).status).toBe(409);
    expect(expectStatus(await call('get', url('?due=true'), shop.merchant), 200).sales).toEqual([]);
    expect(await sql('select sum(amount_paise)::int as n from sale_payments')).toEqual([{ n: 30000 }]);
  });

  it('another shop cannot pay or see the bill, and a payment needs a key', async () => {
    const { sale } = expectStatus(await sell({ paidPaise: 0, customerPhone: '9800000001' }), 201);
    expect(sale.payment.status).toBe('unpaid');
    const other = await flow.openShop({ name: 'Other Shop' });
    expect((await call('post', `/merchant/stores/${other.store.id}/sales/${sale.id}/payments`, other.merchant, { amountPaise: 1, paymentMethod: 'cash' }, key())).status).toBe(404);
    expect((await pay(sale, { amountPaise: 1, paymentMethod: 'cash' }, {})).status).toBe(400);
  });

  it('payments cannot be edited or removed', async () => {
    expectStatus(await sell(), 201);
    await expect(sql('update sale_payments set amount_paise = 1')).rejects.toThrow(/permanent/);
    await expect(sql('delete from sale_payments')).rejects.toThrow(/permanent/);
    await expect(sql('delete from sales')).rejects.toThrow(/permanent/);
    await sql('select delete_store($1)', [shop.store.id]);
    expect(await sql('select 1 from sale_payments')).toEqual([]);
  });
});

describe('retries and mistakes', () => {
  it('a retry finds its bill after a price change; a changed bill under the same key is refused', async () => {
    const once = key();
    const body = { paidPaise: 29000, customerPhone: '9800000001' };
    const { sale } = expectStatus(await sell(body, once), 201);
    await sql('update product_variants set price_paise = 100');
    expect(expectStatus(await sell(body, once), 200)).toMatchObject({ replayed: true, sale: { id: sale.id } });
    const changed = await sell({ paymentMethod: 'upi' }, once);
    expect([changed.status, changed.body.error.code, changed.body.error.details.saleId]).toEqual([409, 'BILL_ALREADY_SAVED', sale.id]);
    expect(await sql('select count(*)::int as n from sales')).toEqual([{ n: 1 }]);
  });

  it('takes no money against an old total', async () => {
    expectStatus(await sell({ expectedTotalPaise: 30000 }), 201);
    await sql('update product_variants set price_paise = 16000');
    const res = await sell({ expectedTotalPaise: 30000 });
    expect([res.status, res.body.error.code, res.body.error.details]).toEqual([409, 'TOTAL_CHANGED', { totalPaise: 32000 }]);
  });

  it('a payment on the wrong bill is undone once, with a new row; other shops cannot', async () => {
    const { sale } = expectStatus(await sell({ paidPaise: 10000, customerPhone: '9800000001' }), 201);
    const undo = (who = shop, store = shop.store.id) => call('post', `/merchant/stores/${store}/sales/${sale.id}/payments/${sale.payments[0].id}/reverse`, who.merchant, {});
    const other = await flow.openShop({ name: 'Other Shop' });
    expect((await undo(other, other.store.id)).status).toBe(404);
    for (let i = 0; i < 2; i += 1) {
      const after = expectStatus(await undo(), 200).sale;
      expect(after.payment).toEqual({ status: 'unpaid', paidPaise: 0, balancePaise: 30000 });
      expect(after.payments.map((p) => p.amountPaise).sort()).toEqual([-10000, 10000]);
    }
    const { analytics } = expectStatus(await call('get', `/merchant/stores/${shop.store.id}/analytics`, shop.merchant), 200);
    expect(analytics.sales).toMatchObject({ counterReceived: { cashPaise: 0 }, counterDuePaise: 30000 });
  });

  it('one payment key cannot stand for two different payments, and the database wants a key', async () => {
    const { sale } = expectStatus(await sell({ paidPaise: 0, customerPhone: '9800000001' }), 201);
    const once = key();
    expectStatus(await pay(sale, { amountPaise: 100, paymentMethod: 'cash' }, once), 201);
    expect((await pay(sale, { amountPaise: 200, paymentMethod: 'cash' }, once)).status).toBe(409);
    await expect(sql(`select record_sale_payment($1, $2, 100, 'cash', null, null)`, [shop.store.id, sale.id])).rejects.toThrow(/IDEMPOTENCY_KEY_REQUIRED/);
  });
});

describe('the migration', () => {
  it('records old bills as paid once, and running it again keeps a balance', async () => {
    const { sale } = expectStatus(await sell({ paidPaise: 10000, customerPhone: '9800000001' }), 201);
    const old = expectStatus(await sell(), 201).sale;
    const file = readFileSync(new URL('../../migrations/0069_counter_billing.sql', import.meta.url), 'utf8');
    const db = await database();
    // As a bill from before this file: no paid amount and no payment row.
    await db.exec(`alter table sale_payments disable trigger user; delete from sale_payments where sale_id = '${old.id}'; alter table sale_payments enable trigger user;
      alter table sales alter column paid_paise drop not null; update sales set paid_paise = null where id = '${old.id}';`);
    await db.exec(file);
    await db.exec(file);
    const rows = await sql(`select s.id, s.balance_paise, (select sum(amount_paise)::int from sale_payments p where p.sale_id = s.id) as paid from sales s order by balance_paise`);
    expect(rows).toEqual([{ id: old.id, balance_paise: 0, paid: 30000 }, { id: sale.id, balance_paise: 20000, paid: 10000 }]);
  });
});

describe('reports', () => {
  it('take a bill discount off the items, and count a late payment on its own day', async () => {
    const { sale } = expectStatus(await sell({ discountPaise: 5000, paidPaise: 0, customerPhone: '9800000001' }), 201);
    await sql(`update sales set created_at = created_at - interval '3 days'`);
    expectStatus(await pay(sale, { amountPaise: 1000, paymentMethod: 'cash' }), 201);
    const day = (offset) => new Date(Date.now() - offset * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const report = async (from, to) => expectStatus(await call('get', `/merchant/stores/${shop.store.id}/analytics?from=${from}&to=${to}`, shop.merchant), 200).analytics;
    expect((await report(day(0), day(0))).sales).toMatchObject({ counterSalesPaise: 0, counterReceived: { cashPaise: 1000 } });
    const then = await report(day(3), day(3));
    expect(then.sales).toMatchObject({ counterSalesPaise: 25000, counterReceived: { cashPaise: 0 }, counterDuePaise: 24000 });
    expect(then.products.categories[0].revenuePaise).toBe(25000);
  });

  it('split the counter money by cash and UPI, count bills, and group sales by category', async () => {
    const { category } = expectStatus(await call('post', `/merchant/stores/${shop.store.id}/categories`, shop.merchant, { name: 'Snacks' }), 201);
    const chips = await flow.addSimpleProduct(shop, { name: 'Chips', pricePaise: 2000, stock: 50, categoryId: category.id });
    expectStatus(await sell({ items: [{ variantId: chips.variant.id, quantity: 5 }], paymentMethod: 'upi' }), 201);
    const { sale } = expectStatus(await sell({ paidPaise: 10000, customerPhone: '9800000001' }), 201);
    expectStatus(await pay(sale, { amountPaise: 3000, paymentMethod: 'upi' }), 201);
    expectStatus(await sell({ items: [{ name: 'Loose sugar', pricePaise: 4000, quantity: 1 }] }), 201);

    const { analytics } = expectStatus(await call('get', `/merchant/stores/${shop.store.id}/analytics`, shop.merchant), 200);
    expect(analytics.sales).toMatchObject({ counterSales: 3, counterSalesPaise: 44000, counterReceived: { cashPaise: 14000, upiPaise: 13000, cardPaise: 0, otherPaise: 0 }, counterDuePaise: 17000 });
    expect(analytics.products.categories).toEqual([
      { categoryId: null, name: 'Other items', units: 3, revenuePaise: 34000 },
      { categoryId: category.id, name: 'Snacks', units: 5, revenuePaise: 10000 },
    ]);
  });
});

describe('before migration 0069', () => {
  it('an ordinary bill still goes through; the new parts say they are not ready', async () => {
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    const rpc = supabaseAdmin.rpc.bind(supabaseAdmin);
    const missing = { data: null, error: { code: 'PGRST202', message: 'missing' } };
    const noTable = new Proxy({}, {
      get: (_, name) => (name === 'then' ? (ok) => ok({ data: null, error: { code: 'PGRST205', message: 'missing' } }) : () => noTable),
    });
    const spies = [
      vi.spyOn(supabaseAdmin, 'rpc').mockImplementation((name, args) => (['record_counter_sale', 'record_sale_payment', 'reverse_sale_payment'].includes(name) ? Promise.resolve(missing) : rpc(name, args))),
      vi.spyOn(supabaseAdmin, 'from').mockImplementation((table) => (table === 'sale_payments' ? noTable : from(table))),
    ];
    try {
      const { sale } = expectStatus(await sell(), 201);
      expect(sale.payment.status).toBe('paid');
      expect((await sell({ paidPaise: 1, customerPhone: '9800000001' })).body.error.code).toBe('NOT_READY');
      expect((await sell({ items: [{ name: 'Sugar', pricePaise: 100, quantity: 1 }] })).body.error.code).toBe('NOT_READY');
      const { analytics } = expectStatus(await call('get', `/merchant/stores/${shop.store.id}/analytics`, shop.merchant), 200);
      expect(analytics.sales.counterReceived).toBeNull();
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});

describe('live stock', () => {
  const available = async () => {
    const { levels } = expectStatus(await call('get', `/merchant/stores/${shop.store.id}/inventory/levels`, shop.merchant), 200);
    const row = levels.find((level) => level.variantId === dal.variant.id);
    return row.quantityOnHand - row.reservedQuantity;
  };
  it('follows a counter sale and stock received, for this shop only', async () => {
    expect(await available()).toBe(10);
    expectStatus(await sell(), 201);
    expect(await available()).toBe(8);
    expectStatus(await call('post', `/merchant/stores/${shop.store.id}/inventory/stock-in`, shop.merchant, { variantId: dal.variant.id, quantity: 5 }), 200);
    expect(await available()).toBe(13);
    const other = await flow.openShop({ name: 'Other Shop' });
    expect((await call('get', `/merchant/stores/${shop.store.id}/inventory/levels`, other.merchant)).status).toBe(404);
  });
});
