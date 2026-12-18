import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '@/merchant/api/client';
import { useToast } from '@/merchant/hooks/useToast';
import { formatPaise } from '@/merchant/lib/money';
import { EmptyState, ErrorState, Spinner, formatDateTime } from '@/merchant/components/common/ui';
import { IconTag } from '@/merchant/components/icons/Icons';

/**
 * Coin campaigns (spec §3.8): extra CPSE coins on orders placed while a
 * campaign runs, up to a coin budget. One screen for both sides:
 *   admin: CPSE campaigns (any shop, some shop types or cities), and a switch
 *          for shops' campaigns;
 *   shop:  its own campaigns, paid by the shop.
 */

export interface CoinCampaign {
  id: string; name: string; description: string | null; kind: 'multiplier' | 'bonus';
  multiplier: number | null; bonusCoins: number | null; minOrderPaise: number;
  shopCategories: string[] | null; cities: string[] | null; store: { id: string; name: string | null } | null;
  fundedBy: 'cpse' | 'shop'; budgetCoins: number; maxPerCustomer: number | null;
  startsAt: string; endsAt: string; isActive: boolean; approved: boolean; state: 'upcoming' | 'running' | 'paused' | 'awaiting_approval' | 'ended';
  spent: { coins: number; remainingCoins: number; valuePaise: number; customers: number; orders: number };
  createdAt: string;
}
export type CampaignBody = Record<string, unknown>;

interface Props {
  queryKey: unknown[];
  load: () => Promise<{ campaigns: CoinCampaign[]; ready: boolean }>;
  create?: (body: CampaignBody) => Promise<{ campaign: CoinCampaign }>;
  update: (id: string, body: CampaignBody) => Promise<{ campaign: CoinCampaign }>;
  /** Which campaigns this viewer may change fully, and which only switch on or off. */
  canEdit: (c: CoinCampaign) => boolean;
  canToggle: (c: CoinCampaign) => boolean;
  /** Admin: approve a shop's campaign. */
  canApprove?: (c: CoinCampaign) => boolean;
  /** Admin: shop types to target, and the shop column. Absent for a shop. */
  shopTypes?: Record<string, string>;
  intro: string;
}

const STATE: Record<CoinCampaign['state'], string> = { upcoming: 'Starts soon', running: 'Running', paused: 'Switched off', awaiting_approval: 'Waiting for CPSE approval', ended: 'Ended' };
const describeCampaign = (c: Pick<CoinCampaign, 'kind' | 'multiplier' | 'bonusCoins' | 'minOrderPaise'>) =>
  `${c.kind === 'multiplier' ? `${c.multiplier}× coins` : `+${c.bonusCoins} bonus coins`}${c.minOrderPaise ? ` on ${formatPaise(c.minOrderPaise)}+` : ''}`;

const localInput = (iso: string) => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const inHours = (h: number) => localInput(new Date(Date.now() + h * 3_600_000).toISOString());
const toIso = (local: string) => new Date(local).toISOString();

export function CoinCampaigns({ queryKey, load, create, update, canEdit, canToggle, canApprove, shopTypes, intro }: Props) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const list = useQuery({ queryKey, queryFn: load });
  const blank = { name: '', description: '', kind: 'multiplier', multiplier: '2', bonusCoins: '', minOrder: '', budget: '', perCustomer: '', startsAt: inHours(0.1), endsAt: inHours(24 * 7), cities: '', shopCategories: [] as string[] };
  const [form, setForm] = useState(blank);
  const [editing, setEditing] = useState<{ id: string; budget: string; endsAt: string } | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey });

  const add = useMutation({
    mutationFn: () => create!({
      name: form.name.trim(),
      ...(form.description.trim() ? { description: form.description.trim() } : {}),
      kind: form.kind,
      ...(form.kind === 'multiplier' ? { multiplier: Number(form.multiplier) } : { bonusCoins: Number(form.bonusCoins) }),
      ...(form.minOrder.trim() ? { minOrderPaise: Math.round(Number(form.minOrder) * 100) } : {}),
      budgetCoins: Number(form.budget),
      ...(form.perCustomer.trim() ? { maxPerCustomer: Number(form.perCustomer) } : {}),
      startsAt: toIso(form.startsAt),
      endsAt: toIso(form.endsAt),
      ...(shopTypes && form.shopCategories.length ? { shopCategories: form.shopCategories } : {}),
      ...(shopTypes && form.cities.trim() ? { cities: form.cities.split(',').map((c) => c.trim()).filter(Boolean) } : {}),
    }),
    onSuccess: ({ campaign }) => { refresh(); setForm(blank); showToast(`${campaign.name} saved: ${STATE[campaign.state].toLowerCase()}.`, 'success'); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const change = useMutation({
    mutationFn: ({ id, body }: { id: string; body: CampaignBody }) => update(id, body),
    onSuccess: () => { refresh(); setEditing(null); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });

  const set = (key: keyof typeof blank) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const rows = list.data?.campaigns ?? [];
  const valueOk = (form.kind === 'multiplier' ? Number(form.multiplier) >= 1.1 : Number(form.bonusCoins) >= 1) && Number(form.budget) >= 1 && form.name.trim();

  return (
    <div className="stack">
      <p className="tiny">{intro}</p>
      {list.isLoading ? <Spinner large /> : list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : list.data && !list.data.ready ? (
        <EmptyState icon={<IconTag size={32} />} title="Campaigns are not set up yet" description="They need database migration 0060. Ask the project owner to run it." />
      ) : rows.length === 0 ? (
        <EmptyState icon={<IconTag size={32} />} title="No campaigns yet" description="A campaign gives extra coins on orders placed while it runs, until its coin budget is used." />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Campaign</th><th>Offer</th>{shopTypes && <th>Where</th>}<th>Budget used</th><th>When</th><th>Live</th></tr></thead>
            <tbody>{rows.map((c) => (
              <tr key={c.id}>
                <td>
                  <strong>{c.name}</strong>
                  <div className="tiny">{STATE[c.state]}{c.fundedBy === 'shop' ? ' · paid by the shop' : ' · paid by CPSE'}</div>
                  {canApprove?.(c) && !c.approved && c.state !== 'ended' && (
                    <button type="button" className="btn btn-primary btn-sm" disabled={change.isPending} onClick={() => change.mutate({ id: c.id, body: { approved: true } })}>Approve</button>
                  )}
                  {canEdit(c) && c.state !== 'ended' && editing?.id !== c.id && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing({ id: c.id, budget: String(c.budgetCoins), endsAt: localInput(c.endsAt) })}>Change budget or end</button>
                  )}
                  {editing?.id === c.id && (
                    <form className="stack" onSubmit={(e: FormEvent) => { e.preventDefault(); change.mutate({ id: c.id, body: { budgetCoins: Number(editing.budget), endsAt: toIso(editing.endsAt) } }); }}>
                      <label className="tiny">Budget (coins)<input className="input-field" type="number" min={Math.max(c.spent.coins, 1)} value={editing.budget} onChange={(e) => setEditing({ ...editing, budget: e.target.value })} required /></label>
                      <label className="tiny">Ends<input className="input-field" type="datetime-local" value={editing.endsAt} onChange={(e) => setEditing({ ...editing, endsAt: e.target.value })} required /></label>
                      <div><button type="submit" className="btn btn-primary btn-sm" disabled={change.isPending}>Save</button> <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(null)}>Cancel</button></div>
                    </form>
                  )}
                </td>
                <td>{describeCampaign(c)}{c.maxPerCustomer ? <div className="tiny">{c.maxPerCustomer}× per customer</div> : null}</td>
                {shopTypes && (
                  <td>
                    {c.store ? c.store.name ?? 'One shop' : 'Every shop'}
                    {c.shopCategories?.length ? <div className="tiny">{c.shopCategories.map((t) => shopTypes[t] ?? t).join(', ')}</div> : null}
                    {c.cities?.length ? <div className="tiny">{c.cities.join(', ')}</div> : null}
                  </td>
                )}
                <td className="numeric">
                  {c.spent.coins} / {c.budgetCoins}
                  <div className="tiny">worth {formatPaise(c.spent.valuePaise)} · {c.spent.orders} orders</div>
                </td>
                <td>{formatDateTime(c.startsAt)}<div className="tiny">to {formatDateTime(c.endsAt)}</div></td>
                <td>
                  {canToggle(c) && c.state !== 'ended' ? (
                    <label className="switch">
                      <input type="checkbox" className="switch-input" aria-label={`${c.name} live`} checked={c.isActive} disabled={change.isPending}
                        onChange={() => change.mutate({ id: c.id, body: { isActive: !c.isActive } })} />
                      <span className="switch-slider" />
                    </label>
                  ) : c.isActive ? 'Yes' : 'No'}
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}

      {create && list.data?.ready !== false && (
        <form className="card stack" onSubmit={(e: FormEvent) => { e.preventDefault(); if (valueOk) add.mutate(); }}>
          <h2 className="admin-section-title">New campaign</h2>
          <div className="rewards-grid">
            <div className="input-wrapper"><label className="input-label" htmlFor="cc-name">Name customers see</label><input id="cc-name" className="input-field" value={form.name} onChange={set('name')} required maxLength={80} placeholder="Diwali double coins" /></div>
            <div className="input-wrapper">
              <label className="input-label" htmlFor="cc-kind">Offer</label>
              <select id="cc-kind" className="input-field" value={form.kind} onChange={set('kind')}>
                <option value="multiplier">More coins (2×, 3×…)</option><option value="bonus">Bonus coins per order</option>
              </select>
            </div>
            {form.kind === 'multiplier' ? (
              <div className="input-wrapper"><label className="input-label" htmlFor="cc-mult">Times the normal coins</label><input id="cc-mult" className="input-field" type="number" min={1.1} max={5} step={0.1} value={form.multiplier} onChange={set('multiplier')} required /></div>
            ) : (
              <div className="input-wrapper"><label className="input-label" htmlFor="cc-bonus">Bonus coins per order</label><input id="cc-bonus" className="input-field" type="number" min={1} max={100000} value={form.bonusCoins} onChange={set('bonusCoins')} required /></div>
            )}
            <div className="input-wrapper"><label className="input-label" htmlFor="cc-budget">Budget (coins, in total)</label><input id="cc-budget" className="input-field" type="number" min={1} value={form.budget} onChange={set('budget')} required /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="cc-min">Minimum order (₹)</label><input id="cc-min" className="input-field" type="number" min={0} step="any" value={form.minOrder} onChange={set('minOrder')} placeholder="None" /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="cc-per">Times per customer</label><input id="cc-per" className="input-field" type="number" min={1} max={1000} value={form.perCustomer} onChange={set('perCustomer')} placeholder="No limit" /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="cc-start">Starts</label><input id="cc-start" className="input-field" type="datetime-local" value={form.startsAt} onChange={set('startsAt')} required /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="cc-end">Ends</label><input id="cc-end" className="input-field" type="datetime-local" value={form.endsAt} min={form.startsAt} onChange={set('endsAt')} required /></div>
            {shopTypes && (
              <div className="input-wrapper"><label className="input-label" htmlFor="cc-cities">Cities (comma separated)</label><input id="cc-cities" className="input-field" value={form.cities} onChange={set('cities')} placeholder="Every city" /></div>
            )}
          </div>
          <div className="input-wrapper"><label className="input-label" htmlFor="cc-desc">Description (optional)</label><input id="cc-desc" className="input-field" value={form.description} onChange={set('description')} maxLength={300} /></div>
          {shopTypes && (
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
          )}
          <p className="tiny">
            Coins go to orders placed while it runs, when they complete, with the usual waiting period. Once the budget is used the campaign gives nothing more.
            After it starts, only its name, end, budget and on/off can change.
          </p>
          <div><button type="submit" className="btn btn-primary" disabled={add.isPending || !valueOk}>Create campaign</button></div>
        </form>
      )}
    </div>
  );
}
