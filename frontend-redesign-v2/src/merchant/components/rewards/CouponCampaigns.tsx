import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '@/merchant/api/client';
import { useToast } from '@/merchant/hooks/useToast';
import { formatPaise } from '@/merchant/lib/money';
import { EmptyState, ErrorState, Spinner, formatDateTime } from '@/merchant/components/common/ui';
import { IconTag } from '@/merchant/components/icons/Icons';

/**
 * Coupon campaigns (spec §3.8 part 2): coupons under one rupee budget. When
 * the budget is used, every coupon in it stops; a cancelled order gives its
 * amount back. Used by Admin → Rewards → CPSE coupons and by the shop's
 * Coupons tab.
 */

export interface CouponCampaign {
  id: string; name: string; storeId: string | null; fundedBy: 'cpse' | 'shop'; budgetPaise: number;
  startsAt: string; endsAt: string; isActive: boolean; state: 'upcoming' | 'running' | 'paused' | 'ended';
  spent: { paise: number; remainingPaise: number; uses: number; customers: number };
  coupons: { id: string; code: string; title: string; isActive: boolean }[];
  createdAt: string;
}

interface Props {
  queryKey: unknown[];
  load: () => Promise<{ campaigns: CouponCampaign[]; ready: boolean }>;
  create: (body: Record<string, unknown>) => Promise<{ campaign: CouponCampaign }>;
  update: (id: string, body: Record<string, unknown>) => Promise<{ campaign: CouponCampaign }>;
  /** The coupons that may join (the shop's own, or CPSE ones). */
  coupons: { id: string; code: string }[];
  editable: boolean;
  intro: string;
}

const STATE: Record<CouponCampaign['state'], string> = { upcoming: 'Starts soon', running: 'Running', paused: 'Switched off', ended: 'Ended' };
const localInput = (iso: string) => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const inHours = (h: number) => localInput(new Date(Date.now() + h * 3_600_000).toISOString());
const toIso = (local: string) => new Date(local).toISOString();

export function CouponCampaigns({ queryKey, load, create, update, coupons, editable, intro }: Props) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const list = useQuery({ queryKey, queryFn: load });
  const blank = { name: '', budget: '', startsAt: inHours(0.1), endsAt: inHours(24 * 7), couponIds: [] as string[] };
  const [form, setForm] = useState(blank);
  const [editing, setEditing] = useState<{ id: string; budget: string; endsAt: string; couponIds: string[] } | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey });

  const add = useMutation({
    mutationFn: () => create({ name: form.name.trim(), budgetPaise: Math.round(Number(form.budget) * 100), startsAt: toIso(form.startsAt), endsAt: toIso(form.endsAt), couponIds: form.couponIds }),
    onSuccess: ({ campaign }) => { refresh(); setForm(blank); showToast(`${campaign.name} saved.`, 'success'); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const change = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => update(id, body),
    onSuccess: () => { refresh(); setEditing(null); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });

  const rows = list.data?.campaigns ?? [];
  const pick = (ids: string[], id: string, on: boolean) => (on ? [...ids, id] : ids.filter((x) => x !== id));
  const Chips = ({ value, onChange, prefix }: { value: string[]; onChange: (ids: string[]) => void; prefix: string }) => (
    <div className="rewards-chips">
      {coupons.length === 0 ? <span className="tiny">No coupons yet: create one first.</span> : coupons.map((c) => (
        <label key={c.id} className="rewards-chip">
          <input type="checkbox" id={`${prefix}-${c.id}`} checked={value.includes(c.id)} onChange={(e) => onChange(pick(value, c.id, e.target.checked))} />
          {c.code}
        </label>
      ))}
    </div>
  );

  return (
    <div className="stack">
      <p className="tiny">{intro}</p>
      {list.isLoading ? <Spinner /> : list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : list.data && !list.data.ready ? (
        <EmptyState icon={<IconTag size={32} />} title="Campaigns are not set up yet" description="They need database migration 0061. Ask the project owner to run it." />
      ) : rows.length === 0 ? (
        <EmptyState icon={<IconTag size={32} />} title="No campaigns yet" description="Group coupons under one budget, for example ₹5,000 for a festival sale." />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Campaign</th><th>Coupons</th><th>Budget used</th><th>When</th><th>Live</th></tr></thead>
            <tbody>{rows.map((c) => (
              <tr key={c.id}>
                <td>
                  <strong>{c.name}</strong><div className="tiny">{STATE[c.state]}</div>
                  {editable && c.state !== 'ended' && editing?.id !== c.id && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing({ id: c.id, budget: String(c.budgetPaise / 100), endsAt: localInput(c.endsAt), couponIds: c.coupons.map((x) => x.id) })}>Change</button>
                  )}
                  {editing?.id === c.id && (
                    <form className="stack" onSubmit={(e: FormEvent) => { e.preventDefault(); change.mutate({ id: c.id, body: { budgetPaise: Math.round(Number(editing.budget) * 100), endsAt: toIso(editing.endsAt), couponIds: editing.couponIds } }); }}>
                      <label className="tiny">Budget (₹)<input className="input-field" type="number" min={Math.max(c.spent.paise / 100, 1)} step="any" value={editing.budget} onChange={(e) => setEditing({ ...editing, budget: e.target.value })} required /></label>
                      <label className="tiny">Ends<input className="input-field" type="datetime-local" value={editing.endsAt} onChange={(e) => setEditing({ ...editing, endsAt: e.target.value })} required /></label>
                      <Chips prefix={`e-${c.id}`} value={editing.couponIds} onChange={(couponIds) => setEditing({ ...editing, couponIds })} />
                      <div><button type="submit" className="btn btn-primary btn-sm" disabled={change.isPending}>Save</button> <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(null)}>Cancel</button></div>
                    </form>
                  )}
                </td>
                <td>{c.coupons.length ? c.coupons.map((x) => x.code).join(', ') : <span className="tiny">None</span>}</td>
                <td className="numeric">{formatPaise(c.spent.paise)} / {formatPaise(c.budgetPaise)}<div className="tiny">{c.spent.uses} orders · {formatPaise(c.spent.remainingPaise)} left</div></td>
                <td>{formatDateTime(c.startsAt)}<div className="tiny">to {formatDateTime(c.endsAt)}</div></td>
                <td>
                  {editable && c.state !== 'ended' ? (
                    <label className="switch">
                      <input type="checkbox" className="switch-input" aria-label={`${c.name} live`} checked={c.isActive} disabled={change.isPending} onChange={() => change.mutate({ id: c.id, body: { isActive: !c.isActive } })} />
                      <span className="switch-slider" />
                    </label>
                  ) : c.isActive ? 'Yes' : 'No'}
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}

      {editable && list.data?.ready !== false && (
        <form className="card stack" onSubmit={(e: FormEvent) => { e.preventDefault(); if (form.name.trim() && Number(form.budget) >= 1) add.mutate(); }}>
          <h3 style={{ marginTop: 0 }}>New coupon campaign</h3>
          <div className="rewards-grid">
            <div className="input-wrapper"><label className="input-label" htmlFor="kc-name">Name</label><input id="kc-name" className="input-field" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required maxLength={80} placeholder="Diwali sale" /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="kc-budget">Budget (₹, in total)</label><input id="kc-budget" className="input-field" type="number" min={1} step="any" value={form.budget} onChange={(e) => setForm({ ...form, budget: e.target.value })} required /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="kc-start">Starts</label><input id="kc-start" className="input-field" type="datetime-local" value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })} required /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="kc-end">Ends</label><input id="kc-end" className="input-field" type="datetime-local" value={form.endsAt} min={form.startsAt} onChange={(e) => setForm({ ...form, endsAt: e.target.value })} required /></div>
          </div>
          <fieldset className="rewards-exclude">
            <legend className="input-label">Coupons in this campaign</legend>
            <Chips prefix="new" value={form.couponIds} onChange={(couponIds) => setForm({ ...form, couponIds })} />
          </fieldset>
          <p className="tiny">The budget counts each order's discount (and any free delivery). When it is used up, these coupons stop working; a cancelled order gives its amount back.</p>
          <div><button type="submit" className="btn btn-primary" disabled={add.isPending || !form.name.trim() || !(Number(form.budget) >= 1)}>Create campaign</button></div>
        </form>
      )}
    </div>
  );
}
