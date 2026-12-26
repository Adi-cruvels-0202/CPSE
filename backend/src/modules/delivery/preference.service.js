import { supabaseAdmin } from '../../lib/supabase.js';
import { AppError, internal } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { openRequestFor, requestDelivery, settings } from './delivery.service.js';

/** A shop's saved choice of who delivers (migration 0068). Only a default: each order can still go either way. */

export const PREFERENCES = ['ask', 'cpse', 'own'];

/** The table is not there yet: 0068 has not been applied. Every shop then decides per order, as before. */
const MISSING = new Set(['42P01', 'PGRST205']);

export async function preferenceOf(storeId) {
  const { data, error } = await supabaseAdmin.from('store_delivery_preferences').select('preference').eq('store_id', storeId).maybeSingle();
  if (error && !MISSING.has(error.code)) throw internal('Could not load the delivery preference.');
  return data?.preference ?? 'ask';
}

/** `GET …/delivery-preference`. `deliveryOn`: whether CPSE delivery can be asked for at all right now. */
export async function view(store) {
  const [preference, s] = await Promise.all([preferenceOf(store.id), settings()]);
  return { preference, deliveryOn: s.isActive };
}

export async function save(store, { preference }) {
  const { error } = await supabaseAdmin.from('store_delivery_preferences').upsert({ store_id: store.id, preference }, { onConflict: 'store_id' });
  if (error && MISSING.has(error.code)) throw new AppError(409, 'NOT_READY', 'Saving this is not available yet. Try again later.');
  if (error) throw internal('Could not save the delivery preference.');
  return view(store);
}

/**
 * After the shop starts preparing an order: ask for CPSE delivery when that is
 * its saved choice. Never throws, because the order has already moved; if it
 * does not work out, the shop sees why on the order and can ask again.
 */
export async function afterPreparing(store, order) {
  try {
    if (order.fulfilment_mode !== 'delivery') return;
    if ((await preferenceOf(store.id)) !== 'cpse') return;
    if (!(await settings()).isActive || (await openRequestFor(order.id))) return;
    // Asked for and called off by hand already: the shop has decided for this order.
    const { data: earlier } = await supabaseAdmin.from('delivery_requests').select('id').eq('order_id', order.id).limit(1);
    if (earlier?.length) return;
    await requestDelivery(store, order.id, { by: 'system' });
  } catch (error) {
    logger.warn('could not ask for CPSE delivery by the saved preference', { orderId: order.id, reason: error?.message });
  }
}
