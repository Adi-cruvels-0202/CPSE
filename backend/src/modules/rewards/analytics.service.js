import { supabaseAdmin } from '../../lib/supabase.js';
import { internal } from '../../lib/errors.js';
import { checkRange } from '../delivery/deliveryReports.service.js';
import { getSettings } from './rewards.service.js';

/**
 * Reward analytics (migration 0067): what coins, coin campaigns and coupons
 * did in a period of India dates, by city and shop type, with every overlapping
 * campaign's budget used and left. Read-only; the database does the sums.
 * Customers are never named: only counts and totals leave here.
 */
export async function analytics({ from, to }) {
  const { start, end } = checkRange(from, to);
  const [{ data, error }, settings] = await Promise.all([
    supabaseAdmin.rpc('reward_analytics', { p_from: start, p_to: end }),
    getSettings(),
  ]);
  if (error) throw internal('Could not work out the reward analytics.');
  const report = data ?? {};
  return {
    from,
    to,
    coinValuePaise: settings.coinValuePaise,
    totals: report.totals ?? {},
    byCity: report.byCity ?? [],
    byShopType: report.byShopType ?? [],
    byDay: report.byDay ?? [],
    coinCampaigns: report.coinCampaigns ?? [],
    couponCampaigns: report.couponCampaigns ?? [],
    coupons: report.coupons ?? [],
  };
}
