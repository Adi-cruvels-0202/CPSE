/**
 * Coins back for lines the shop could not pack (migration 0062), against real
 * Postgres: each line keeps its coin share, a line packed in part, not at all
 * or substituted gives its share back (off the order's discount, as coins in
 * the wallet), a later cancellation returns only the rest, and the funding
 * record follows.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
});

const RULES = { redemptionEnabled: true, coinValuePaise: 20, maxRedeemPercent: 50, minRedeemCoins: 10 };
const orderPath = (shop, orderId) => `/merchant/stores/${shop.store.id}/orders/${orderId}`;
const unavailable = (shop, orderId, itemId, quantityLeft) =>
  call('post', `${orderPath(shop, orderId)}/items/${itemId}/unavailable`, shop.merchant, { quantityLeft });
const wallet = async (customer) => expectStatus(await call('get', '/me/rewards', customer.auth), 200).wallet;
const orderRow = async (id) => (await sql(
  'select discount_paise, subtotal_paise, tax_paise, delivery_fee_paise, total_paise, coins_redeemed, coin_discount_paise, coins_returned, coin_discount_returned_paise from orders where id = $1', [id]))[0];
const shares = async (id) => Object.fromEntries((await sql(
  'select product_name as name, coin_discount_paise as share from order_items where order_id = $1 and is_active', [id])).map((r) => [r.name, r.share]));

/** 3 × rice 1 kg (₹120) and 1 × dal (₹150), 200 coins (₹40) used, accepted. */
async function coinOrder({ paymentMethod = 'online', coins = 200 } = {}) {
  const admin = await flow.newAdmin();
  expectStatus(await call('put', '/admin/rewards/settings', admin.auth, RULES), 200);
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 20 });
  const dal = await flow.addSimpleProduct(shop, { name: 'Toor Dal', pricePaise: 15000, stock: 10 });
  const customer = await flow.newCustomer();
  expectStatus(await call('post', `/admin/rewards/wallets/${customer.id}/adjust`, admin.auth, { coins: 300, reason: 'Starting coins' }), 200);
  await flow.addToCart(customer, shop.store.id, rice.product.id, rice.kg.id, 3);
  await flow.addToCart(customer, shop.store.id, dal.product.id, dal.variant.id, 1);
  const { order } = expectStatus(await flow.placeOrder(customer, { storeId: shop.store.id, paymentMethod, redeemCoins: coins }), 201);
  if (paymentMethod === 'online') await flow.payOnline(customer, order.id);
  expectStatus(await call('post', `${orderPath(shop, order.id)}/accept`, shop.merchant, {}), 200);
  const detail = expectStatus(await call('get', orderPath(shop, order.id), shop.merchant), 200).order;
  const line = (name) => detail.items.find((i) => i.productName === name);
  return { admin, shop, customer, order: detail, rice, riceLine: line('Basmati Rice'), dalLine: line('Toor Dal') };
}

const consistent = (row) => expect(row.total_paise).toBe(row.subtotal_paise - row.discount_paise + row.delivery_fee_paise + row.tax_paise);

describe('each line keeps its coin share', () => {
  it('the shares add up to the coin discount', async () => {
    const { order } = await coinOrder();
    const row = await orderRow(order.id);
    expect(row).toMatchObject({ coins_redeemed: 200, coin_discount_paise: 4000, coins_returned: 0, coin_discount_returned_paise: 0 });
    const s = await shares(order.id);
    expect(s['Basmati Rice'] + s['Toor Dal']).toBe(4000);
    expect(s['Basmati Rice']).toBeGreaterThan(s['Toor Dal']);
  });
});

describe('coins come back for what is not packed', () => {
  it('part of a line, then a whole line, then the rest on cancellation', async () => {
    const { shop, customer, order, riceLine, dalLine } = await coinOrder();
    expect((await wallet(customer)).available).toBe(100);
    const before = await orderRow(order.id);
    const s = await shares(order.id);

    // 2 of 3 kg rice: a third of the rice share comes back.
    expectStatus(await unavailable(shop, order.id, riceLine.id, 2), 200);
    const riceBack = s['Basmati Rice'] - Math.floor((s['Basmati Rice'] * 2) / 3);
    let row = await orderRow(order.id);
    expect(row.coin_discount_returned_paise).toBe(riceBack);
    expect(row.coins_returned).toBe(Math.ceil((200 * riceBack) / 4000));
    expect(row.discount_paise).toBe(before.discount_paise - riceBack);
    consistent(row);
    expect((await wallet(customer)).available).toBe(100 + row.coins_returned);

    // No dal at all: its whole share comes back.
    expectStatus(await unavailable(shop, order.id, dalLine.id, 0), 200);
    row = await orderRow(order.id);
    const back = riceBack + s['Toor Dal'];
    expect(row.coin_discount_returned_paise).toBe(back);
    expect(row.coins_returned).toBe(Math.ceil((200 * back) / 4000));
    expect(row.discount_paise).toBe(before.discount_paise - back);
    consistent(row);
    expect((await wallet(customer)).available).toBe(100 + row.coins_returned);

    // Who pays for the coin discount shrinks with it.
    const [funding] = await sql('select coins, discount_paise, platform_paise, merchant_paise, status from reward_funding_records where order_id = $1', [order.id]);
    expect(funding).toMatchObject({ coins: 200 - row.coins_returned, discount_paise: 4000 - back, status: 'pending' });
    expect(funding.platform_paise + funding.merchant_paise).toBe(funding.discount_paise);

    // The customer and the shop see it.
    const mine = expectStatus(await call('get', `/orders/${order.id}`, customer.auth), 200).order;
    expect(mine.coins).toMatchObject({ used: 200, returned: row.coins_returned, returnedDiscountPaise: back });
    const theirs = expectStatus(await call('get', orderPath(shop, order.id), shop.merchant), 200).order;
    expect(theirs.coins).toMatchObject({ used: 200, returned: row.coins_returned });

    // Called off: only what has not come back yet, so every coin is home once.
    expectStatus(await call('post', `/orders/${order.id}/cancel`, customer.auth, { reason: 'Changed my mind' }), 200);
    expect((await wallet(customer)).available).toBe(300);
    const ledger = await sql(`select kind, coins from reward_ledger where order_id = $1 order by created_at`, [order.id]);
    expect(ledger.filter((e) => e.kind === 'redeem_return').reduce((t, e) => t + e.coins, 0)).toBe(200);
  });

  it('a substitute keeps the coin share up to its price, so the total never goes up', async () => {
    const { shop, customer, order, rice, riceLine } = await coinOrder({ paymentMethod: 'online' });
    const s = await shares(order.id);
    const before = await orderRow(order.id);
    const { substitution } = expectStatus(
      await call('post', `${orderPath(shop, order.id)}/substitutions`, shop.merchant, { orderItemId: riceLine.id, variantId: rice.halfKg.id, note: '1 kg sold out' }), 201);
    expectStatus(await call('post', `/substitutions/${substitution.id}/respond`, customer.auth, { approve: true }), 200);

    const [substitute] = await sql(`select quantity, unit_price_paise, coin_discount_paise from order_items where order_id = $1 and is_active and variant_id = $2`, [order.id, rice.halfKg.id]);
    const kept = Math.min(s['Basmati Rice'], substitute.quantity * substitute.unit_price_paise);
    expect(substitute.coin_discount_paise).toBe(kept);
    const row = await orderRow(order.id);
    expect(row.coin_discount_returned_paise).toBe(s['Basmati Rice'] - kept);
    expect(row.discount_paise).toBe(before.discount_paise - (s['Basmati Rice'] - kept));
    consistent(row);
    expect(row.total_paise).toBeLessThanOrEqual(before.total_paise);
    // Paid online: the cash back is exactly the drop in the total, never the coins again.
    const refunds = await sql(`select coalesce(sum(amount_paise), 0)::int as paid_back from refunds where order_id = $1 and kind = 'adjustment'`, [order.id]);
    expect(refunds[0].paid_back).toBe(before.total_paise - row.total_paise);
    expect((await wallet(customer)).available).toBe(100 + row.coins_returned);
  });

  it('a same-price substitute changes nothing about coins or money', async () => {
    const { shop, customer, order, riceLine } = await coinOrder({ paymentMethod: 'online' });
    const twin = await flow.addSimpleProduct(shop, { name: 'Other Rice', pricePaise: 12000, stock: 10, taxPercent: 5 });
    const before = await orderRow(order.id);
    const { substitution } = expectStatus(
      await call('post', `${orderPath(shop, order.id)}/substitutions`, shop.merchant, { orderItemId: riceLine.id, variantId: twin.variant.id }), 201);
    expectStatus(await call('post', `/substitutions/${substitution.id}/respond`, customer.auth, { approve: true }), 200);
    const row = await orderRow(order.id);
    expect(row).toMatchObject({ coins_returned: 0, coin_discount_returned_paise: 0, discount_paise: before.discount_paise, total_paise: before.total_paise });
    expect(await sql(`select 1 from refunds where order_id = $1`, [order.id])).toEqual([]);
    expect((await wallet(customer)).available).toBe(100);
  });

  it('a prepaid order gets back only the money difference, not the coins twice', async () => {
    const { shop, order, dalLine } = await coinOrder({ paymentMethod: 'online' });
    const s = await shares(order.id);
    const before = await orderRow(order.id);
    expectStatus(await unavailable(shop, order.id, dalLine.id, 0), 200);
    const [refund] = await sql(`select amount_paise from refunds where order_id = $1 and kind = 'adjustment'`, [order.id]);
    // The dal cost ₹150; ₹(its coin share) of that was paid with coins, which come back as coins.
    expect(refund.amount_paise).toBe(15000 - s['Toor Dal']);
    expect(refund.amount_paise).toBe(before.total_paise - (await orderRow(order.id)).total_paise);
  });
});

describe('who pays', () => {
  it('the shop/CPSE split shrinks from the original split, without drifting', async () => {
    const { shop, order, riceLine, dalLine } = await coinOrder();
    // The shop funds half of the coin discount (set as an admin would).
    await sql(`update reward_funding_records set merchant_paise = 2000, platform_paise = 2000 where order_id = $1`, [order.id]);
    expectStatus(await unavailable(shop, order.id, riceLine.id, 2), 200);
    expectStatus(await unavailable(shop, order.id, dalLine.id, 0), 200);
    const [funding] = await sql('select discount_paise, merchant_paise, platform_paise, original_discount_paise, original_merchant_paise from reward_funding_records where order_id = $1', [order.id]);
    expect(funding).toMatchObject({ original_discount_paise: 4000, original_merchant_paise: 2000 });
    expect(funding.merchant_paise).toBe(Math.floor((2000 * funding.discount_paise) / 4000));
    expect(funding.merchant_paise + funding.platform_paise).toBe(funding.discount_paise);
  });
});

describe('safety', () => {
  it('a repeated give-back changes nothing', async () => {
    const { order, riceLine } = await coinOrder();
    const s = await shares(order.id);
    await sql('select return_coin_share($1, $2, $3)', [order.id, riceLine.id, s['Basmati Rice'] - 100]);
    const once = await orderRow(order.id);
    const [{ again }] = await sql('select return_coin_share($1, $2, $3) as again', [order.id, riceLine.id, s['Basmati Rice'] - 100]);
    expect(again).toBe(0);
    expect(await orderRow(order.id)).toEqual(once);
  });

  it('an order with no line shares (placed before 0062) behaves as before', async () => {
    const { shop, customer, order, dalLine } = await coinOrder();
    await sql('update order_items set coin_discount_paise = 0 where order_id = $1', [order.id]);
    const before = await orderRow(order.id);
    expectStatus(await unavailable(shop, order.id, dalLine.id, 0), 200);
    const row = await orderRow(order.id);
    expect(row).toMatchObject({ coins_returned: 0, coin_discount_returned_paise: 0, discount_paise: before.discount_paise });
    expect((await wallet(customer)).available).toBe(100);
  });

  it('the database keeps returned coins within what was used', async () => {
    const { order } = await coinOrder();
    await expect(sql('update orders set coins_returned = 201 where id = $1', [order.id])).rejects.toThrow(/orders_coins_returned/);
    await expect(sql('update order_items set coin_discount_paise = -1 where order_id = $1', [order.id])).rejects.toThrow(/order_items_coin_discount/);
  });
});
