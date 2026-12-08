import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, internal, notFound, unprocessable } from '../../lib/errors.js';
import { recordAdminAction } from '../admin/adminLog.js';
import { COUPON_COLUMNS } from '../benefits/benefits.service.js';

/**
 * CPSE-wide coupons (migration 0055, decision D2): the same coupons table and
 * checkout rules as a shop's coupons, with no store. Usable at any shop (or
 * only some shop types), funded by CPSE. Admin → Rewards → Coupons.
 */

const fail = (error, message) => {
  if (error) throw internal(message);
};

export const toAdminCoupon = (row, usage = { uses: 0, discountPaise: 0 }) => ({
  id: row.id,
  code: row.code,
  title: row.title,
  description: row.description ?? null,
  discountType: row.discount_type,
  percentOff: row.percent_off ?? null,
  amountOffPaise: row.amount_off_paise ?? null,
  maxDiscountPaise: row.max_discount_paise ?? null,
  minOrderPaise: row.min_order_paise,
  startsAt: row.starts_at,
  endsAt: row.ends_at ?? null,
  maxUses: row.max_uses ?? null,
  maxUsesPerCustomer: row.max_uses_per_customer,
  audience: row.audience,
  shopCategories: row.shop_categories ?? null,
  stackableWithCoins: row.stackable_with_coins ?? true,
  isActive: row.is_active,
  uses: usage.uses,
  discountGivenPaise: usage.discountPaise,
  createdAt: row.created_at,
});

async function usageOf(ids) {
  if (!ids.length) return new Map();
  const { data, error } = await supabaseAdmin
    .from('coupon_redemptions').select('coupon_id, discount_paise, waived_delivery_paise').in('coupon_id', ids).eq('status', 'applied');
  fail(error, 'Could not load coupon usage.');
  const map = new Map();
  for (const r of data ?? []) {
    const u = map.get(r.coupon_id) ?? { uses: 0, discountPaise: 0 };
    u.uses += 1;
    u.discountPaise += r.discount_paise + r.waived_delivery_paise;
    map.set(r.coupon_id, u);
  }
  return map;
}

export async function listCoupons() {
  const { data, error } = await supabaseAdmin.from('coupons').select(COUPON_COLUMNS).is('store_id', null).order('created_at', { ascending: false });
  fail(error, 'Could not load coupons.');
  const usage = await usageOf((data ?? []).map((c) => c.id));
  return { coupons: (data ?? []).map((c) => toAdminCoupon(c, usage.get(c.id))) };
}

const toRow = (input) => {
  const row = {};
  const map = {
    title: 'title', description: 'description', discountType: 'discount_type', percentOff: 'percent_off', amountOffPaise: 'amount_off_paise',
    maxDiscountPaise: 'max_discount_paise', minOrderPaise: 'min_order_paise', startsAt: 'starts_at', endsAt: 'ends_at', maxUses: 'max_uses',
    maxUsesPerCustomer: 'max_uses_per_customer', audience: 'audience', shopCategories: 'shop_categories', stackableWithCoins: 'stackable_with_coins', isActive: 'is_active',
  };
  for (const [key, column] of Object.entries(map)) if (input[key] !== undefined) row[column] = input[key];
  if (row.shop_categories && row.shop_categories.length === 0) row.shop_categories = null;
  return row;
};

function translate(error) {
  if (error?.code === '23505') return new AppError(409, 'COUPON_CODE_TAKEN', 'A CPSE coupon already uses that code.');
  if (error?.code === '23514') return unprocessable('INVALID_COUPON', 'Those coupon details do not fit together (value for the type, dates, limits).');
  return internal('Could not save the coupon.');
}

export async function createCoupon(admin, input) {
  const { data, error } = await supabaseAdmin
    .from('coupons')
    .insert({ ...toRow(input), code: input.code.toUpperCase(), store_id: null, source: 'platform', created_by: admin.id })
    .select(COUPON_COLUMNS)
    .single();
  if (error) throw translate(error);
  await recordAdminAction(admin, { action: 'platform_coupon_created', targetType: 'coupon', targetId: data.id, targetLabel: data.code, details: { title: data.title } });
  return { coupon: toAdminCoupon(data) };
}

export async function updateCoupon(admin, couponId, changes) {
  const { data: before, error: readError } = await supabaseAdmin.from('coupons').select(COUPON_COLUMNS).eq('id', couponId).is('store_id', null).maybeSingle();
  fail(readError, 'Could not load the coupon.');
  if (!before) throw notFound('Coupon');
  const { data, error } = await supabaseAdmin.from('coupons').update(toRow(changes)).eq('id', couponId).select(COUPON_COLUMNS).single();
  if (error) throw translate(error);
  const a = toAdminCoupon(before);
  const b = toAdminCoupon(data);
  const details = {};
  for (const key of Object.keys(changes)) if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) details[key] = { from: a[key], to: b[key] };
  if (Object.keys(details).length) {
    await recordAdminAction(admin, { action: 'platform_coupon_changed', targetType: 'coupon', targetId: couponId, targetLabel: data.code, details });
  }
  const usage = await usageOf([couponId]);
  return { coupon: toAdminCoupon(data, usage.get(couponId)) };
}
