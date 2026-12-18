import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '@/merchant/api/client';
import { useToast } from '@/merchant/hooks/useToast';
import { formatPaise } from '@/merchant/lib/money';
import { EmptyState, ErrorState, Pagination, Spinner, formatDateTime } from '@/merchant/components/common/ui';
import { IconTag, IconUser } from '@/merchant/components/icons/Icons';
import { adminApi, type PlatformCoupon } from './adminApi';
import { CouponCampaigns } from '@/merchant/components/rewards/CouponCampaigns';

/**
 * Admin → Rewards → CPSE coupons and Referrals (migration 0055). Platform
 * coupons use the shops' coupon engine with no shop: any shop (or some shop
 * types), funded by CPSE. `can` and the shop-type labels come from the console.
 */

type Can = (permission: string) => boolean;

const describe = (c: PlatformCoupon) =>
  c.discountType === 'percent'
    ? `${c.percentOff}% off${c.maxDiscountPaise ? ` (up to ${formatPaise(c.maxDiscountPaise)})` : ''}`
    : c.discountType === 'flat'
      ? `${formatPaise(c.amountOffPaise ?? 0)} off`
      : 'Free delivery';
const AUDIENCE: Record<string, string> = { all: 'Everyone', new: 'New to CPSE', returning: 'Returning customers' };

export function PlatformCoupons({ can, shopTypes }: { can: Can; shopTypes: Record<string, string> }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const list = useQuery({ queryKey: ['admin-platform-coupons'], queryFn: () => adminApi.platformCoupons() });
  const blank = { code: '', title: '', discountType: 'flat', value: '', maxDiscount: '', minOrder: '', maxUses: '', perCustomer: '1', endsAt: '', audience: 'all', stackableWithCoins: true, shopCategories: [] as string[] };
  const [form, setForm] = useState(blank);
  const editable = can('rewards.configure');

  const create = useMutation({
    mutationFn: () => adminApi.createPlatformCoupon({
      code: form.code.trim().toUpperCase(),
      title: form.title.trim(),
      discountType: form.discountType,
      ...(form.discountType === 'percent' ? { percentOff: Number(form.value) } : {}),
      ...(form.discountType === 'flat' ? { amountOffPaise: Math.round(Number(form.value) * 100) } : {}),
      ...(form.maxDiscount.trim() && form.discountType === 'percent' ? { maxDiscountPaise: Math.round(Number(form.maxDiscount) * 100) } : {}),
      minOrderPaise: Math.round(Number(form.minOrder || '0') * 100),
      ...(form.maxUses.trim() ? { maxUses: Number(form.maxUses) } : {}),
      maxUsesPerCustomer: Number(form.perCustomer || '1'),
      ...(form.endsAt ? { endsAt: new Date(`${form.endsAt}T23:59:59`).toISOString() } : {}),
      audience: form.audience,
      stackableWithCoins: form.stackableWithCoins,
      ...(form.shopCategories.length ? { shopCategories: form.shopCategories } : {}),
    }),
    onSuccess: ({ coupon }) => {
      queryClient.invalidateQueries({ queryKey: ['admin-platform-coupons'] });
      queryClient.invalidateQueries({ queryKey: ['admin-log'] });
      setForm(blank);
      showToast(`${coupon.code} is live at every ${coupon.shopCategories?.length ? 'chosen kind of ' : ''}shop.`, 'success');
    },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const toggle = useMutation({
    mutationFn: (c: PlatformCoupon) => adminApi.updatePlatformCoupon(c.id, { isActive: !c.isActive }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin-platform-coupons'] }),
    onError: (e) => showToast(errorMessage(e), 'error'),
  });

  const set = (key: keyof typeof blank) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const rows = list.data?.coupons ?? [];
  const valueOk = form.discountType === 'free_delivery' || Number(form.value) > 0;

  return (
    <div className="stack">
      {list.isLoading ? <Spinner large /> : list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : rows.length === 0 ? (
        <EmptyState icon={<IconTag size={32} />} title="No CPSE coupons yet" description="A CPSE coupon works at every shop (or the kinds you choose). CPSE pays for the discount." />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Code</th><th>Offer</th><th>Who</th><th>Used</th><th>Ends</th><th>Live</th></tr></thead>
            <tbody>{rows.map((c) => (
              <tr key={c.id}>
                <td><strong>{c.code}</strong><div className="tiny">{c.title}</div></td>
                <td>{describe(c)}{c.minOrderPaise ? <div className="tiny">on {formatPaise(c.minOrderPaise)}+</div> : null}{!c.stackableWithCoins ? <div className="tiny">not with coins</div> : null}</td>
                <td>{AUDIENCE[c.audience] ?? c.audience}{c.shopCategories?.length ? <div className="tiny">{c.shopCategories.map((t) => shopTypes[t] ?? t).join(', ')}</div> : null}</td>
                <td className="numeric">{c.uses}{c.maxUses ? ` / ${c.maxUses}` : ''}<div className="tiny">{formatPaise(c.discountGivenPaise)} given</div></td>
                <td>{c.endsAt ? formatDateTime(c.endsAt) : 'No end'}</td>
                <td>
                  {editable ? (
                    <label className="switch">
                      <input type="checkbox" className="switch-input" aria-label={`${c.code} live`} checked={c.isActive} disabled={toggle.isPending} onChange={() => toggle.mutate(c)} />
                      <span className="switch-slider" />
                    </label>
                  ) : c.isActive ? 'Yes' : 'No'}
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}

      <section className="card stack">
        <h2 className="admin-section-title">Campaigns: coupons under one budget</h2>
        <CouponCampaigns
          queryKey={['admin-coupon-campaigns']}
          load={() => adminApi.couponCampaigns()}
          create={(body) => adminApi.createCouponCampaign(body)}
          update={(id, body) => adminApi.updateCouponCampaign(id, body)}
          coupons={rows.map((c) => ({ id: c.id, code: c.code }))}
          editable={editable}
          intro="Put CPSE coupons under one rupee budget (CPSE pays). Shops' own campaigns are theirs and are not listed here."
        />
      </section>

      {editable && (
        <form className="card stack" onSubmit={(e: FormEvent) => { e.preventDefault(); if (valueOk) create.mutate(); }}>
          <h2 className="admin-section-title">New CPSE coupon</h2>
          <div className="rewards-grid">
            <div className="input-wrapper"><label className="input-label" htmlFor="pc-code">Code</label><input id="pc-code" className="input-field" value={form.code} onChange={set('code')} required pattern="[A-Za-z0-9_-]{3,30}" placeholder="WELCOME50" /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="pc-title">Title customers see</label><input id="pc-title" className="input-field" value={form.title} onChange={set('title')} required maxLength={80} /></div>
            <div className="input-wrapper">
              <label className="input-label" htmlFor="pc-type">Discount</label>
              <select id="pc-type" className="input-field" value={form.discountType} onChange={set('discountType')}>
                <option value="flat">₹ off</option><option value="percent">% off</option><option value="free_delivery">Free delivery</option>
              </select>
            </div>
            {form.discountType !== 'free_delivery' && (
              <div className="input-wrapper"><label className="input-label" htmlFor="pc-value">{form.discountType === 'percent' ? 'Percent off' : 'Amount off (₹)'}</label><input id="pc-value" className="input-field" type="number" min={1} step="any" value={form.value} onChange={set('value')} required /></div>
            )}
            {form.discountType === 'percent' && (
              <div className="input-wrapper"><label className="input-label" htmlFor="pc-max">Biggest discount (₹)</label><input id="pc-max" className="input-field" type="number" min={1} step="any" value={form.maxDiscount} onChange={set('maxDiscount')} placeholder="No limit" /></div>
            )}
            <div className="input-wrapper"><label className="input-label" htmlFor="pc-min">Minimum order (₹)</label><input id="pc-min" className="input-field" type="number" min={0} step="any" value={form.minOrder} onChange={set('minOrder')} /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="pc-uses">Total uses</label><input id="pc-uses" className="input-field" type="number" min={1} value={form.maxUses} onChange={set('maxUses')} placeholder="No limit" /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="pc-per">Uses per customer</label><input id="pc-per" className="input-field" type="number" min={1} max={1000} value={form.perCustomer} onChange={set('perCustomer')} /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="pc-end">Last day</label><input id="pc-end" className="input-field" type="date" value={form.endsAt} onChange={set('endsAt')} /></div>
            <div className="input-wrapper">
              <label className="input-label" htmlFor="pc-aud">Who can use it</label>
              <select id="pc-aud" className="input-field" value={form.audience} onChange={set('audience')}>
                <option value="all">Everyone</option><option value="new">New to CPSE (first order)</option><option value="returning">Returning customers</option>
              </select>
            </div>
          </div>
          <label className="switch rewards-switch">
            <input type="checkbox" className="switch-input" checked={form.stackableWithCoins} onChange={(e) => setForm({ ...form, stackableWithCoins: e.target.checked })} />
            <span className="switch-slider" />
            <span>Can be used together with CPSE coins</span>
          </label>
          <fieldset className="rewards-exclude">
            <legend className="input-label">Only at these kinds of shop (none ticked = every shop)</legend>
            <div className="rewards-chips">
              {Object.entries(shopTypes).map(([value, label]) => (
                <label key={value} className="rewards-chip">
                  <input type="checkbox" checked={form.shopCategories.includes(value)}
                    onChange={(e) => setForm({ ...form, shopCategories: e.target.checked ? [...form.shopCategories, value] : form.shopCategories.filter((t) => t !== value) })} />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
          <div><button type="submit" className="btn btn-primary" disabled={create.isPending || !valueOk || !form.code.trim() || !form.title.trim()}>Create coupon</button></div>
        </form>
      )}
    </div>
  );
}

const REF_STATUS: Record<string, string> = { pending: 'Waiting for first order', rewarded: 'Paid', rejected: 'Stopped' };

export function Referrals({ can }: { can: Can }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [stopping, setStopping] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const list = useQuery({ queryKey: ['admin-referrals', status, page], queryFn: () => adminApi.referrals({ status: status || undefined, page }) });
  const reject = useMutation({
    mutationFn: (id: string) => adminApi.rejectReferral(id, reason.trim()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-referrals'] });
      queryClient.invalidateQueries({ queryKey: ['admin-log'] });
      setStopping(null);
      setReason('');
      showToast('Referral stopped. No coins will be paid for it.', 'success');
    },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const rows = list.data?.data.referrals ?? [];
  const who = (p: { name?: string | null; email?: string | null; phone?: string | null }) => (
    <>{p.name ?? '—'}<div className="tiny">{[p.email, p.phone].filter(Boolean).join(' · ')}</div></>
  );
  return (
    <div className="stack">
      <div className="filters-bar">
        <div className="input-wrapper">
          <label className="input-label" htmlFor="rf-status">Status</label>
          <select id="rf-status" className="input-field" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="">All</option><option value="pending">Waiting for first order</option><option value="rewarded">Paid</option><option value="rejected">Stopped</option>
          </select>
        </div>
      </div>
      {list.isLoading ? <Spinner large /> : list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : rows.length === 0 ? (
        <EmptyState icon={<IconUser size={32} />} title="No referrals" description="They appear when a new customer joins with a friend's code." />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Joined</th><th>Referred by</th><th>New customer</th><th>Status</th><th /></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <td>{formatDateTime(r.createdAt)}</td>
                <td>{who(r.referrer)}</td>
                <td>{who(r.referee)}</td>
                <td>{REF_STATUS[r.status] ?? r.status}{r.status === 'rewarded' ? <div className="tiny">{r.referrerCoins} + {r.refereeCoins} coins</div> : null}{r.rejectedReason ? <div className="tiny">{r.rejectedReason}</div> : null}</td>
                <td>
                  {r.status === 'pending' && can('rewards.adjust') && (stopping === r.id ? (
                    <form className="stack" onSubmit={(e: FormEvent) => { e.preventDefault(); if (reason.trim().length >= 3) reject.mutate(r.id); }}>
                      <input className="input-field" aria-label="Why stop it" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why stop it?" />
                      <button type="submit" className="btn btn-danger btn-sm" disabled={reason.trim().length < 3 || reject.isPending}>Stop</button>
                    </form>
                  ) : (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStopping(r.id)}>Stop…</button>
                  ))}
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <Pagination meta={list.data?.meta} onPage={setPage} />
    </div>
  );
}
