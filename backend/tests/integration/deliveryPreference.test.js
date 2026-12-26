/**
 * A shop's saved delivery choice (migration 0068), against real Postgres:
 * "always CPSE" asks for a rider once, when the order starts being prepared;
 * "I deliver" and "ask me" never do; and nothing about it can stop an order.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql, createUser } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { supabaseAdmin } = await import('../../src/lib/supabase.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
});

async function setup({ deliveryOn = true, rider = true } = {}) {
  const admin = await flow.newAdmin();
  expectStatus(await call('put', '/admin/delivery/settings', admin.auth, { isActive: deliveryOn }), 200);
  const shop = await flow.openShop();
  await flow.publish(shop);
  const rice = await flow.addRice(shop, { stock1kg: 100 });
  if (rider) {
    const id = await createUser({ fullName: 'Ravi', phone: '+919800000001' });
    await sql(
      `insert into riders (id, full_name, phone, vehicle_type, status, is_online, last_lat, last_lng, last_seen_at)
       values ($1, 'Ravi', '9800000001', 'scooter', 'approved', true, 30.909, 75.85, now())`, [id]);
  }
  return { shop, rice, path: `/merchant/stores/${shop.store.id}` };
}

const prefer = (ctx, preference) => call('put', `${ctx.path}/delivery-preference`, ctx.shop.merchant, { preference });

async function accepted(ctx, fulfilmentMode = 'delivery') {
  const customer = await flow.newCustomer('Asha Verma');
  const address = await flow.addAddress(customer);
  await flow.addToCart(customer, ctx.shop.store.id, ctx.rice.product.id, ctx.rice.kg.id, 1);
  const { order } = expectStatus(await flow.placeOrder(customer, {
    storeId: ctx.shop.store.id, fulfilmentMode, ...(fulfilmentMode === 'delivery' ? { addressId: address.id } : {}),
  }), 201);
  expectStatus(await call('post', `${ctx.path}/orders/${order.id}/accept`, ctx.shop.merchant, {}), 200);
  return `${ctx.path}/orders/${order.id}`;
}
const prepare = async (ctx, order) => expectStatus(await call('post', `${order}/status`, ctx.shop.merchant, { status: 'preparing' }), 200);
const requests = () => sql('select status, requested_by from delivery_requests order by created_at');

describe('saving it', () => {
  it('starts as "ask", keeps what the shop picks, and only for its own shop', async () => {
    const ctx = await setup();
    expect(expectStatus(await call('get', `${ctx.path}/delivery-preference`, ctx.shop.merchant), 200)).toEqual({ preference: 'ask', deliveryOn: true });
    expect(expectStatus(await prefer(ctx, 'cpse'), 200).preference).toBe('cpse');
    expect(expectStatus(await prefer(ctx, 'own'), 200).preference).toBe('own');
    expect(await sql('select preference from store_delivery_preferences')).toEqual([{ preference: 'own' }]);
    expect((await prefer(ctx, 'sometimes')).status).toBe(422);

    const other = await flow.openShop({ name: 'Other shop' });
    expect((await call('put', `${ctx.path}/delivery-preference`, other.merchant, { preference: 'cpse' })).status).toBe(404);
    expect((await call('get', `${ctx.path}/delivery-preference`, other.merchant)).status).toBe(404);
  });
});

describe('using it', () => {
  it('"always CPSE" asks for a rider when preparing starts, not at accept', async () => {
    const ctx = await setup();
    expectStatus(await prefer(ctx, 'cpse'), 200);
    const order = await accepted(ctx);
    expect(await requests()).toEqual([]);
    await prepare(ctx, order);
    expect(await requests()).toEqual([{ status: 'searching', requested_by: 'system' }]);
    const view = expectStatus(await call('get', `${order}/delivery`, ctx.shop.merchant), 200);
    expect(view).toMatchObject({ preference: 'cpse', canRequest: false, delivery: { status: 'searching' } });
  });

  it('never asks twice: not over an open request, and not after the shop called one off', async () => {
    const ctx = await setup();
    expectStatus(await prefer(ctx, 'cpse'), 200);
    const open = await accepted(ctx);
    expectStatus(await call('post', `${open}/delivery`, ctx.shop.merchant, {}), 200);
    await prepare(ctx, open);
    expect(await requests()).toHaveLength(1);

    const calledOff = await accepted(ctx);
    expectStatus(await call('post', `${calledOff}/delivery`, ctx.shop.merchant, {}), 200);
    expectStatus(await call('post', `${calledOff}/delivery/cancel`, ctx.shop.merchant, { reason: 'I will take it' }), 200);
    await prepare(ctx, calledOff);
    expect(await requests()).toHaveLength(2);
  });

  it.each(['ask', 'own'])('"%s" never asks, and the button still works', async (preference) => {
    const ctx = await setup();
    expectStatus(await prefer(ctx, preference), 200);
    const order = await accepted(ctx);
    await prepare(ctx, order);
    expect(await requests()).toEqual([]);
    expect(expectStatus(await call('get', `${order}/delivery`, ctx.shop.merchant), 200)).toMatchObject({ canRequest: true, preference });
    expectStatus(await call('post', `${order}/delivery`, ctx.shop.merchant, {}), 200);
  });

  it('leaves pickup orders alone, and does nothing while CPSE delivery is off', async () => {
    const ctx = await setup();
    expectStatus(await prefer(ctx, 'cpse'), 200);
    await prepare(ctx, await accepted(ctx, 'pickup'));
    await sql('update delivery_settings set is_active = false');
    await prepare(ctx, await accepted(ctx));
    expect(await requests()).toEqual([]);
  });

  it('no rider free: the order still moves, and the shop sees why and can ask again', async () => {
    const ctx = await setup({ rider: false });
    expectStatus(await prefer(ctx, 'cpse'), 200);
    const order = await accepted(ctx);
    const { order: moved } = await prepare(ctx, order);
    expect(moved.status).toBe('preparing');
    const view = expectStatus(await call('get', `${order}/delivery`, ctx.shop.merchant), 200);
    expect(view.canRequest).toBe(true);
    expect(view.delivery).toMatchObject({ status: 'failed' });
    expect(view.delivery.failureReason).toBeTruthy();
  });

  it('before the migration is applied, orders and the delivery panel work as before', async () => {
    const ctx = await setup();
    const order = await accepted(ctx);
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    const missing = { data: null, error: { code: 'PGRST205', message: 'no table' } };
    const spy = vi.spyOn(supabaseAdmin, 'from').mockImplementation((table) =>
      table === 'store_delivery_preferences'
        ? { select: () => ({ eq: () => ({ maybeSingle: async () => missing }) }), upsert: async () => missing }
        : from(table));
    try {
      await prepare(ctx, order);
      expect(expectStatus(await call('get', `${order}/delivery`, ctx.shop.merchant), 200)).toMatchObject({ preference: 'ask', canRequest: true });
      expect((await prefer(ctx, 'cpse')).status).toBe(409);
    } finally {
      spy.mockRestore();
    }
  });
});
