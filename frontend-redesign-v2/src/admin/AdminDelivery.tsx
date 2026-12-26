import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '@/merchant/api/client';
import { useToast } from '@/merchant/hooks/useToast';
import { formatPaise } from '@/merchant/lib/money';
import { EmptyState, ErrorState, Modal, PageHeader, Pagination, Spinner, SubTabs, formatDateTime } from '@/merchant/components/common/ui';
import { IconTag, IconUser } from '@/merchant/components/icons/Icons';
import { ProofPhoto } from '@/components/cpse/ProofPhoto';
import { RiderStatements } from "./RiderStatements";
import { adminApi, type AdminRider, type DeliveryProvider, type DeliverySettings, type DeliveryZone, type ReportFigures, type ReportQuery, type RiderIncentive } from './adminApi';

/**
 * Admin → Delivery and Admin → Riders (migration 0054). Operations watch and
 * steer every delivery (assign a rider, cancel), set the rules, partners and
 * zones; riders are reviewed, approved or suspended, and payouts recorded.
 * `can` comes from the console, which knows the admin's role.
 */

type Can = (permission: string) => boolean;

const STATUS_TONE: Record<string, string> = {
  delivered: 'badge-success', failed: 'badge-danger', cancelled: 'badge-danger',
  assigned: 'badge-info', picked_up: 'badge-info', in_transit: 'badge-info',
  requested: 'badge-warning', searching: 'badge-warning',
};
const Tile = ({ label, value }: { label: string; value: string | number }) => (
  <div className="metric-tile"><div className="metric__label">{label}</div><div className="metric__value">{value}</div></div>
);
const rupees = (paise: number | null | undefined) => (paise == null ? '' : String(paise / 100));
const toPaise = (value: string) => (value.trim() === '' ? null : Math.round(Number(value) * 100));

// ── Delivery ────────────────────────────────────────────────────────────────

export function DeliveryPage({ can }: { can: Can }) {
  const [tab, setTab] = useState<'deliveries' | 'reports' | 'settings'>('deliveries');
  return (
    <div>
      <PageHeader title="Delivery" subtitle="CPSE riders first, partners (Rapido, Uber Direct) when no rider is free." />
      <SubTabs value={tab} onChange={setTab} options={[{ value: 'deliveries', label: 'Deliveries' }, { value: 'reports', label: 'Reports' }, { value: 'settings', label: 'Rules, partners & zones' }]} />
      {tab === 'deliveries' && <Deliveries can={can} />}
      {tab === 'reports' && <DeliveryReports can={can} />}
      {tab === 'settings' && <DeliverySettingsPanel can={can} />}
    </div>
  );
}

function Deliveries({ can }: { can: Can }) {
  const [status, setStatus] = useState('open');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const summary = useQuery({ queryKey: ['admin-delivery-summary'], queryFn: () => adminApi.deliverySummary(), refetchInterval: 30_000 });
  const list = useQuery({ queryKey: ['admin-deliveries', status, page], queryFn: () => adminApi.deliveries({ status: status || undefined, page }), refetchInterval: 20_000 });
  const sm = summary.data?.summary;
  const rows = list.data?.data.deliveries ?? [];
  return (
    <div className="stack">
      {sm && (
        <div className="metric-grid">
          <Tile label="In progress" value={sm.open} />
          <Tile label="Delivered (7 days)" value={sm.lastSevenDays.byStatus.delivered ?? 0} />
          <Tile label="Not arranged (7 days)" value={sm.lastSevenDays.byStatus.failed ?? 0} />
          <Tile label="Riders online" value={sm.riders.online} />
          <Tile label="Riders waiting for approval" value={sm.riders.applied} />
        </div>
      )}
      <div className="filters-bar">
        <div className="input-wrapper">
          <label className="input-label" htmlFor="dl-status">Status</label>
          <select id="dl-status" className="input-field" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="open">In progress</option>
            <option value="">All</option>
            <option value="delivered">Delivered</option>
            <option value="failed">Not arranged</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </div>
      </div>
      {list.isLoading ? <Spinner large /> : list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : rows.length === 0 ? (
        <EmptyState icon={<IconTag size={32} />} title="No deliveries here" description="Deliveries appear when shops ask for a rider." />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Asked</th><th>Shop</th><th>Order</th><th>By</th><th>Rider</th><th>Status</th><th /></tr></thead>
            <tbody>{rows.map((d) => (
              <tr key={d.id}>
                <td>{formatDateTime(d.createdAt)}</td>
                <td>{d.storeName ?? '—'}</td>
                <td>{d.orderNumber ?? '—'}</td>
                <td>{d.providerLabel ?? '—'}</td>
                <td>{d.rider?.name ?? '—'}</td>
                <td><span className={`badge ${STATUS_TONE[d.status] ?? ''}`}>{d.statusLabel}</span>{d.failureReason && d.status === 'failed' ? <div className="tiny">{d.failureReason}</div> : null}</td>
                <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(d.id)}>Open</button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <Pagination meta={list.data?.meta} onPage={setPage} />
      {open && <DeliveryModal id={open} can={can} onClose={() => setOpen(null)} />}
    </div>
  );
}

// ── Reports (spec §1.8) ─────────────────────────────────────────────────────

const indiaDay = (offsetDays = 0) => new Date(Date.now() + 330 * 60_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
const pct = (v: number | null) => (v == null ? '—' : `${v}%`);
const mins = (v: number | null) => (v == null ? '—' : `${v} min`);

const money = (v: number | undefined) => formatPaise(v ?? 0);

function FiguresRow({ name, f, showMoney }: { name: string; f: ReportFigures; showMoney: boolean }) {
  return (
    <tr>
      <td>{name}</td>
      <td className="numeric">{f.total}</td>
      <td className="numeric">{f.delivered}</td>
      <td className="numeric">{f.failed}</td>
      <td className="numeric">{f.cancelled}</td>
      <td className="numeric">{pct(f.successRate)}</td>
      <td className="numeric">{mins(f.avgMinutesToDoor)}</td>
      {showMoney && (
        <>
          <td className="numeric">{money(f.customerFeePaise)}</td>
          <td className="numeric">{money(f.partnerCostPaise)}</td>
          <td className="numeric">{money(f.partnerCostAtRiskPaise)}</td>
          <td className="numeric">{money(f.riderPayPaise)}</td>
        </>
      )}
    </tr>
  );
}

function FiguresTable({ caption, first, rows, showMoney }: { caption: string; first: string; rows: { key: string; name: string; f: ReportFigures }[]; showMoney: boolean }) {
  return (
    <section className="card stack">
      <h2 className="admin-section-title">{caption}</h2>
      {rows.length === 0 ? <p className="tiny">No deliveries.</p> : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>{first}</th><th>Asked</th><th>Delivered</th><th>Failed</th><th>Cancelled</th><th>Success</th><th>Avg to door</th>
                {showMoney && <><th>Customers paid</th><th>Partner cost</th><th>Partner cost at risk</th><th>Rider pay</th></>}
              </tr>
            </thead>
            <tbody>{rows.map((r) => <FiguresRow key={r.key} name={r.name} f={r.f} showMoney={showMoney} />)}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Admin → Delivery → Reports: by partner, area and day, why deliveries failed, and a CSV. */
function DeliveryReports({ can }: { can: Can }) {
  const { showToast } = useToast();
  const zones = useQuery({ queryKey: ['admin-delivery-zones'], queryFn: () => adminApi.deliveryZones() });
  const [draft, setDraft] = useState<ReportQuery>({ from: indiaDay(-6), to: indiaDay(0), provider: '', zoneId: '' });
  const [query, setQuery] = useState<ReportQuery>(draft);
  const [open, setOpen] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const clean = (q: ReportQuery): ReportQuery => ({ from: q.from, to: q.to, ...(q.provider ? { provider: q.provider } : {}), ...(q.zoneId ? { zoneId: q.zoneId } : {}) });
  const report = useQuery({ queryKey: ['admin-delivery-report', clean(query)], queryFn: () => adminApi.deliveryReport(clean(query)) });
  const set = (key: keyof ReportQuery) => (e: { target: { value: string } }) => setDraft({ ...draft, [key]: e.target.value });
  const exportCsv = async () => {
    setDownloading(true);
    try {
      const { blob, filename, truncated } = await adminApi.exportDeliveryReport(clean(query));
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename ?? 'cpse-deliveries.csv';
      a.click();
      URL.revokeObjectURL(url);
      showToast(truncated ? 'Downloaded the first 20,000 deliveries. Choose fewer days for the rest.' : 'Report downloaded.', truncated ? 'error' : 'success');
    } catch (e) {
      showToast(errorMessage(e), 'error');
    } finally {
      setDownloading(false);
    }
  };
  const r = report.data?.report;

  return (
    <div className="stack">
      <form className="card filters-bar" onSubmit={(e: FormEvent) => { e.preventDefault(); setQuery(draft); }}>
        <div className="input-wrapper"><label className="input-label" htmlFor="rp-from">From</label><input id="rp-from" className="input-field" type="date" value={draft.from} max={draft.to} onChange={set('from')} required /></div>
        <div className="input-wrapper"><label className="input-label" htmlFor="rp-to">To</label><input id="rp-to" className="input-field" type="date" value={draft.to} min={draft.from} onChange={set('to')} required /></div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="rp-provider">Partner</label>
          <select id="rp-provider" className="input-field" value={draft.provider} onChange={set('provider')}>
            <option value="">All</option><option value="own_fleet">CPSE riders</option><option value="rapido">Rapido</option><option value="uber_direct">Uber Direct</option>
          </select>
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="rp-zone">Area</label>
          <select id="rp-zone" className="input-field" value={draft.zoneId} onChange={set('zoneId')}>
            <option value="">All areas</option>
            {(zones.data?.zones ?? []).map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
            <option value="none">Outside any zone</option>
          </select>
        </div>
        <button type="submit" className="btn btn-primary">Show</button>
        {can('delivery.reports') && (
          <button type="button" className="btn btn-secondary" onClick={exportCsv} disabled={downloading || !r || r.totals.total === 0}>{downloading ? 'Preparing…' : 'Download CSV'}</button>
        )}
      </form>
      <p className="tiny">
        India dates, up to 92 days, counted by when the delivery was asked for. An area is the zone around the pickup point. Each order's delivery fee counts
        once. Partner cost is the quoted price of delivered trips; "at risk" is booked partner trips that failed or were cancelled, which may still be
        charged. Rider pay includes bonuses; corrections are shown on their own. The CSV has no customer names, phones or addresses.
      </p>

      {report.isLoading ? <Spinner large /> : report.error ? <ErrorState error={report.error} onRetry={() => report.refetch()} /> : r && (
        <>
          {r.truncated && <p className="tiny" role="alert">Over 20,000 deliveries in this range: the figures cover the first 20,000. Choose fewer days.</p>}
          <div className="metric-grid">
            <Tile label="Asked for" value={r.totals.total} />
            <Tile label="Delivered" value={r.totals.delivered} />
            <Tile label="Failed / cancelled" value={`${r.totals.failed} / ${r.totals.cancelled}`} />
            <Tile label="Success rate" value={pct(r.totals.successRate)} />
            <Tile label="Avg request to door" value={mins(r.totals.avgMinutesToDoor)} />
            <Tile label="Avg pickup to door" value={mins(r.totals.avgMinutesPickupToDoor)} />
            {r.includesMoney && r.totals.riderAdjustmentsPaise != null && <Tile label="Rider pay corrections" value={money(r.totals.riderAdjustmentsPaise)} />}
          </div>
          {r.totals.total === 0 ? <EmptyState icon={<IconTag size={32} />} title="No deliveries in this range" description="Try other dates or filters." /> : (
            <>
              <FiguresTable caption="By partner" first="Partner" rows={r.byProvider.map((p) => ({ key: p.provider ?? 'undecided', name: p.label, f: p }))} showMoney={r.includesMoney} />
              <FiguresTable caption="By area" first="Area" rows={r.byZone.map((z) => ({ key: z.zoneId ?? 'none', name: z.name, f: z }))} showMoney={r.includesMoney} />
              <section className="card stack">
                <h2 className="admin-section-title">Why deliveries failed or were cancelled</h2>
                {r.failures.reasons.length === 0 ? <p className="tiny">None in this range.</p> : (
                  <>
                    <p className="tiny">Stopped by: {r.failures.stoppedBy.map((s) => `${s.label} ${s.failed + s.cancelled}`).join(' · ')}</p>
                    <div className="table-container table-scroll">
                      <table className="table">
                        <thead><tr><th>Reason</th><th>Outcome</th><th className="numeric">Count</th></tr></thead>
                        <tbody>{r.failures.reasons.map((x) => <tr key={`${x.status}-${x.reason}`}><td>{x.reason}</td><td>{x.status === 'failed' ? 'Failed' : 'Cancelled'}</td><td className="numeric">{x.count}</td></tr>)}</tbody>
                      </table>
                    </div>
                    <h3 className="tiny" style={{ margin: 0 }}>Latest</h3>
                    <ul className="tiny" style={{ margin: 0 }}>
                      {r.failures.latest.map((l) => (
                        <li key={l.id}>
                          {formatDateTime(l.at)} · {l.storeName ?? 'Shop'}{l.orderNumber ? ` #${l.orderNumber}` : ''} · {l.providerLabel ?? '—'} · {l.status === 'failed' ? 'failed' : 'cancelled'}
                          {l.stoppedBy ? ` by ${l.stoppedBy.toLowerCase()}` : ''}: {l.reason}
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(l.id)}>Open</button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </section>
              <FiguresTable caption="By day" first="Date" rows={r.byDay.map((d) => ({ key: d.date, name: d.date, f: d }))} showMoney={r.includesMoney} />
            </>
          )}
        </>
      )}
      {open && <DeliveryModal id={open} can={can} onClose={() => setOpen(null)} />}
    </div>
  );
}

function DeliveryModal({ id, can, onClose }: { id: string; can: Can; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const detail = useQuery({ queryKey: ['admin-delivery', id], queryFn: () => adminApi.delivery(id) });
  const riders = useQuery({ queryKey: ['admin-riders', 'approved', '', 1], queryFn: () => adminApi.riders({ status: 'approved' }), enabled: can('delivery.manage') });
  const [riderId, setRiderId] = useState('');
  const [reason, setReason] = useState('');
  const refresh = (data: unknown) => {
    queryClient.setQueryData(['admin-delivery', id], data);
    for (const k of ['admin-deliveries', 'admin-delivery-summary', 'admin-log']) queryClient.invalidateQueries({ queryKey: [k] });
  };
  const assign = useMutation({ mutationFn: () => adminApi.assignDelivery(id, riderId), onSuccess: (d) => { refresh(d); showToast('Assigned.', 'success'); }, onError: (e) => showToast(errorMessage(e), 'error') });
  const cancel = useMutation({ mutationFn: () => adminApi.cancelDelivery(id, reason.trim()), onSuccess: (d) => { refresh(d); setReason(''); showToast('Delivery cancelled.', 'success'); }, onError: (e) => showToast(errorMessage(e), 'error') });

  const d = detail.data?.delivery;
  const isOpen = d && ['requested', 'searching', 'assigned', 'picked_up', 'in_transit'].includes(d.status);
  return (
    <Modal title={d ? `Delivery · ${d.statusLabel}` : 'Delivery'} size="lg" onClose={onClose} busy={assign.isPending || cancel.isPending}>
      {detail.isLoading ? <Spinner /> : detail.error || !d ? <ErrorState error={detail.error} onRetry={() => detail.refetch()} /> : (
        <div className="stack">
          <div className="detail-row"><span className="detail-label">By</span><span>{d.providerLabel ?? '—'}{d.bookingRef ? ` · ${d.bookingRef}` : ''}{d.providerCostPaise != null ? ` · costs ${formatPaise(d.providerCostPaise)}` : ''}</span></div>
          <div className="detail-row"><span className="detail-label">Rider</span><span>{d.rider ? `${d.rider.name ?? '—'}${d.rider.phone ? ` · ${d.rider.phone}` : ''}` : '—'}</span></div>
          <div className="detail-row"><span className="detail-label">Distance</span><span>{d.distanceKm != null ? `${d.distanceKm} km` : 'Unknown (no location on the address)'}</span></div>
          {d.proofPhoto && <ProofPhoto takenAt={d.proofPhoto.takenAt} load={() => adminApi.deliveryProofPhoto(d.id)} />}
          {d.failureReason && <p className="tiny" role="alert">{d.failureReason}</p>}

          <h3 className="admin-section-title">Quotes</h3>
          <ul className="tiny" style={{ margin: 0 }}>
            {detail.data!.quotes.map((q, i) => (
              <li key={i}>{q.providerLabel}: {q.serviceable ? `${formatPaise(q.pricePaise ?? 0)}, about ${q.etaMinutes} min` : q.reason ?? 'not available'}{q.chosen ? ' — chosen' : ''}</li>
            ))}
          </ul>
          {detail.data!.offers.length > 0 && (
            <>
              <h3 className="admin-section-title">Rider offers</h3>
              <ul className="tiny" style={{ margin: 0 }}>
                {detail.data!.offers.map((o) => <li key={o.id}>{o.rider.name ?? 'Rider'} — {o.status}{o.distanceKm != null ? ` · ${o.distanceKm} km away` : ''}{o.by === 'admin' ? ' · by an admin' : ''}</li>)}
              </ul>
            </>
          )}
          <h3 className="admin-section-title">Timeline</h3>
          <ol className="tiny" style={{ margin: 0 }}>{d.timeline.map((t, i) => <li key={i}>{formatDateTime(t.at)} — {t.label} ({t.source}){t.note ? `: ${t.note}` : ''}</li>)}</ol>

          {isOpen && can('delivery.manage') && (
            <>
              {['requested', 'searching'].includes(d.status) && (
                <form className="filters-bar" onSubmit={(e: FormEvent) => { e.preventDefault(); if (riderId) assign.mutate(); }}>
                  <div className="input-wrapper" style={{ flex: 1 }}>
                    <label className="input-label" htmlFor="dl-rider">Give it to a rider (they agreed by phone)</label>
                    <select id="dl-rider" className="input-field" value={riderId} onChange={(e) => setRiderId(e.target.value)}>
                      <option value="">Choose an approved rider</option>
                      {(riders.data?.data.riders ?? []).filter((r) => !r.onDelivery).map((r) => <option key={r.id} value={r.id}>{r.fullName}{r.isOnline ? ' · online' : ''}</option>)}
                    </select>
                  </div>
                  <button type="submit" className="btn btn-primary" disabled={!riderId || assign.isPending}>Assign</button>
                </form>
              )}
              <form className="filters-bar" onSubmit={(e: FormEvent) => { e.preventDefault(); if (reason.trim().length >= 3) cancel.mutate(); }}>
                <div className="input-wrapper" style={{ flex: 1 }}>
                  <label className="input-label" htmlFor="dl-cancel">Cancel the delivery — reason</label>
                  <input id="dl-cancel" className="input-field" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
                </div>
                <button type="submit" className="btn btn-danger" disabled={reason.trim().length < 3 || cancel.isPending}>Cancel delivery</button>
              </form>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}

function DeliverySettingsPanel({ can }: { can: Can }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const settings = useQuery({ queryKey: ['admin-delivery-settings'], queryFn: () => adminApi.deliverySettings() });
  const providers = useQuery({ queryKey: ['admin-delivery-providers'], queryFn: () => adminApi.deliveryProviders() });
  const zones = useQuery({ queryKey: ['admin-delivery-zones'], queryFn: () => adminApi.deliveryZones() });
  const [form, setForm] = useState<Record<string, string | boolean> | null>(null);
  const editable = can('delivery.manage');

  useEffect(() => {
    const s = settings.data?.settings;
    if (!s || form) return;
    setForm({
      isActive: s.isActive, selection: s.selection, offerTimeoutSeconds: String(s.offerTimeoutSeconds), maxOfferAttempts: String(s.maxOfferAttempts),
      searchRadiusKm: String(s.searchRadiusKm), avgSpeedKmph: String(s.avgSpeedKmph),
      riderBase: rupees(s.riderBasePaise), riderPerKm: rupees(s.riderPerKmPaise), riderCancel: rupees(s.riderCancelPaise),
      proofPhotoRequired: s.proofPhotoRequired,
      maxActiveDeliveries: String(s.maxActiveDeliveries ?? 1),
    });
  }, [settings.data, form]);

  const save = useMutation({
    mutationFn: (body: Partial<DeliverySettings>) => adminApi.saveDeliverySettings(body),
    onSuccess: ({ settings: saved }) => {
      queryClient.setQueryData(['admin-delivery-settings'], { settings: saved });
      queryClient.invalidateQueries({ queryKey: ['admin-log'] });
      setForm(null);
      showToast(saved.isActive ? 'Saved. Shops can ask for CPSE delivery.' : 'Saved. CPSE delivery is off; shops deliver themselves.', 'success');
    },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const provider = useMutation({
    mutationFn: ({ code, body }: { code: string; body: Partial<DeliveryProvider> }) => adminApi.updateDeliveryProvider(code, body),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['admin-delivery-providers'] }); showToast('Partner saved.', 'success'); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });

  if (settings.isLoading || !form) return settings.error ? <ErrorState error={settings.error} onRetry={() => settings.refetch()} /> : <Spinner large />;
  const set = (key: string, value: string | boolean) => setForm({ ...form, [key]: value });
  const field = (key: string, label: string, hint?: string) => (
    <div className="input-wrapper">
      <label className="input-label" htmlFor={`ds-${key}`}>{label}</label>
      <input id={`ds-${key}`} className="input-field" type="number" min={0} step="any" value={String(form[key])} disabled={!editable} onChange={(e) => set(key, e.target.value)} />
      {hint && <span className="tiny">{hint}</span>}
    </div>
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({
      isActive: Boolean(form.isActive), selection: form.selection as DeliverySettings['selection'],
      offerTimeoutSeconds: Number(form.offerTimeoutSeconds), maxOfferAttempts: Number(form.maxOfferAttempts),
      searchRadiusKm: Number(form.searchRadiusKm), avgSpeedKmph: Number(form.avgSpeedKmph),
      riderBasePaise: toPaise(String(form.riderBase)) ?? 0, riderPerKmPaise: toPaise(String(form.riderPerKm)) ?? 0, riderCancelPaise: toPaise(String(form.riderCancel)) ?? 0,
      proofPhotoRequired: Boolean(form.proofPhotoRequired),
      maxActiveDeliveries: Number(form.maxActiveDeliveries),
    });
  };

  return (
    <div className="stack">
      <form className="card stack" onSubmit={submit}>
        <h2 className="admin-section-title">Rules</h2>
        {!editable && <p className="tiny">Your role can see the rules but not change them.</p>}
        <label className="switch rewards-switch">
          <input type="checkbox" className="switch-input" checked={Boolean(form.isActive)} disabled={!editable} onChange={(e) => set('isActive', e.target.checked)} />
          <span className="switch-slider" />
          <span>CPSE delivery is on (shops can ask for a rider)</span>
        </label>
        <label className="switch rewards-switch">
          <input type="checkbox" className="switch-input" checked={Boolean(form.proofPhotoRequired)} disabled={!editable} onChange={(e) => set('proofPhotoRequired', e.target.checked)} />
          <span className="switch-slider" />
          <span>Riders must take a photo at the door before finishing a delivery</span>
        </label>
        <div className="rewards-grid">
          <div className="input-wrapper">
            <label className="input-label" htmlFor="ds-selection">How to choose</label>
            <select id="ds-selection" className="input-field" value={String(form.selection)} disabled={!editable} onChange={(e) => set('selection', e.target.value)}>
              <option value="own_fleet_first">CPSE riders first, then the cheapest partner</option>
              <option value="cheapest">Cheapest option</option>
              <option value="fastest">Fastest option</option>
            </select>
          </div>
          {field('offerTimeoutSeconds', 'Seconds a rider has to accept', '15–600.')}
          {field('maxOfferAttempts', 'Riders to try before a partner', '1–20.')}
          {field('searchRadiusKm', 'Look for riders within (km)')}
          {field('avgSpeedKmph', 'Average speed for time estimates (km/h)')}
          {field('riderBase', 'Rider pay per delivery (₹)')}
          {field('riderPerKm', 'Plus per km (₹)')}
          {field('riderCancel', 'Rider pay when a trip they took is called off (₹)')}
          {field('maxActiveDeliveries', 'Deliveries a rider can carry at once', '1–5. Riders at the limit get no new offers.')}
        </div>
        {editable && <div><button type="submit" className="btn btn-primary" disabled={save.isPending}>Save rules</button></div>}
      </form>

      <section className="card stack">
        <h2 className="admin-section-title">Partners</h2>
        <p className="tiny">Rapido and Uber Direct use test couriers until partner access is set up on the server.</p>
        {providers.isLoading ? <Spinner /> : (
          <div className="table-container table-scroll">
            <table className="table">
              <thead><tr><th>Partner</th><th>On</th><th>Priority</th><th>Max cost (₹)</th><th>Max time (min)</th></tr></thead>
              <tbody>{(providers.data?.providers ?? []).map((p) => <ProviderRow key={p.code} provider={p} editable={editable} onSave={(body) => provider.mutate({ code: p.code, body })} />)}</tbody>
            </table>
          </div>
        )}
      </section>

      <RiderBonuses zones={zones.data?.zones ?? []} editable={editable} />

      <Zones zones={zones.data?.zones ?? []} editable={editable} />
    </div>
  );
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const daysText = (days: number[]) => (days.length === 7 ? 'every day' : days.map((d) => DAYS[d]).join(', '));
const todayIndia = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/** Rider pay → bonuses (migration 0059): peak-hour and daily-target rules. Paused, never deleted. */
function RiderBonuses({ zones, editable }: { zones: DeliveryZone[]; editable: boolean }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const rules = useQuery({ queryKey: ['admin-rider-incentives'], queryFn: () => adminApi.riderIncentives() });
  const blank = { kind: 'peak' as 'peak' | 'daily_target', name: '', amount: '', startTime: '19:00', endTime: '22:00', target: '10', days: [0, 1, 2, 3, 4, 5, 6], zoneId: '', startsOn: todayIndia(), endsOn: '' };
  const [form, setForm] = useState(blank);
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['admin-rider-incentives'] });
    queryClient.invalidateQueries({ queryKey: ['admin-log'] });
  };
  const create = useMutation({
    mutationFn: () => adminApi.createRiderIncentive({
      kind: form.kind, name: form.name.trim(), amountPaise: toPaise(form.amount) ?? 0, daysOfWeek: form.days,
      ...(form.kind === 'peak' ? { startTime: form.startTime, endTime: form.endTime } : { targetDeliveries: Number(form.target) }),
      zoneId: form.zoneId || null, startsOn: form.startsOn, endsOn: form.endsOn || null,
    }),
    onSuccess: () => { refresh(); setForm(blank); showToast('Bonus added. It counts from the next delivery.', 'success'); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const toggle = useMutation({
    mutationFn: (rule: RiderIncentive) => adminApi.updateRiderIncentive(rule.id, { isActive: !rule.isActive }),
    onSuccess: ({ rule }) => { refresh(); showToast(rule.isActive ? 'Bonus is on.' : 'Bonus paused. Bonuses already earned stay.', 'success'); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const toggleDay = (d: number) => setForm({ ...form, days: form.days.includes(d) ? form.days.filter((x) => x !== d) : [...form.days, d].sort() });
  const list = rules.data?.rules ?? [];

  return (
    <section className="card stack">
      <h2 className="admin-section-title">Rider bonuses</h2>
      <p className="tiny">
        Extra pay for CPSE riders, on top of the per-delivery pay above. Times are India time. A peak bonus is paid for each delivery
        finished inside its hours; a daily target is paid once a day when a rider reaches it. Changing or pausing a bonus never changes
        what riders already earned.
      </p>
      {rules.isLoading ? <Spinner /> : rules.error ? <ErrorState error={rules.error} onRetry={() => rules.refetch()} /> : rules.data && !rules.data.available ? (
        <p className="tiny" role="status">Bonuses need database update 0059. They appear here once it is applied.</p>
      ) : list.length === 0 ? <p className="tiny">No bonuses yet.</p> : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Bonus</th><th>Pays</th><th>When</th><th>Where</th><th>Dates</th><th>On</th></tr></thead>
            <tbody>
              {list.map((r) => (
                <tr key={r.id}>
                  <td>{r.name}</td>
                  <td className="numeric">{formatPaise(r.amountPaise)}{r.kind === 'peak' ? ' each' : ''}</td>
                  <td>{r.kind === 'peak' ? `${r.startTime}–${r.endTime}` : `${r.targetDeliveries} deliveries`}, {daysText(r.daysOfWeek)}</td>
                  <td>{r.zone?.name ?? 'All areas'}</td>
                  <td>{r.startsOn}{r.endsOn ? ` to ${r.endsOn}` : ' onwards'}</td>
                  <td>
                    <label className="switch">
                      <input type="checkbox" className="switch-input" aria-label={`${r.name} on`} checked={r.isActive} disabled={!editable || toggle.isPending} onChange={() => toggle.mutate(r)} />
                      <span className="switch-slider" />
                    </label>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editable && rules.data?.available && (
        <form className="stack" onSubmit={(e: FormEvent) => { e.preventDefault(); create.mutate(); }}>
          <div className="rewards-grid">
            <div className="input-wrapper">
              <label className="input-label" htmlFor="rb-kind">Kind</label>
              <select id="rb-kind" className="input-field" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as 'peak' | 'daily_target' })}>
                <option value="peak">Peak hours: extra per delivery</option>
                <option value="daily_target">Daily target: once a day</option>
              </select>
            </div>
            <div className="input-wrapper"><label className="input-label" htmlFor="rb-name">Name riders see</label><input id="rb-name" className="input-field" value={form.name} onChange={set('name')} required minLength={2} maxLength={80} placeholder={form.kind === 'peak' ? 'Evening rush' : '10 deliveries a day'} /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="rb-amount">Bonus (₹)</label><input id="rb-amount" className="input-field" type="number" min={0.01} max={1000} step="0.01" value={form.amount} onChange={set('amount')} required /></div>
            {form.kind === 'peak' ? (
              <>
                <div className="input-wrapper"><label className="input-label" htmlFor="rb-start">From</label><input id="rb-start" className="input-field" type="time" value={form.startTime} onChange={set('startTime')} required /></div>
                <div className="input-wrapper"><label className="input-label" htmlFor="rb-end">Until</label><input id="rb-end" className="input-field" type="time" value={form.endTime} onChange={set('endTime')} required /><span className="tiny">Same day; no overnight hours.</span></div>
              </>
            ) : (
              <div className="input-wrapper"><label className="input-label" htmlFor="rb-target">Deliveries in a day</label><input id="rb-target" className="input-field" type="number" min={1} max={100} value={form.target} onChange={set('target')} required /></div>
            )}
            <div className="input-wrapper">
              <label className="input-label" htmlFor="rb-zone">Area</label>
              <select id="rb-zone" className="input-field" value={form.zoneId} onChange={set('zoneId')}>
                <option value="">All areas</option>
                {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
              </select>
              <span className="tiny">Counts deliveries picked up in the zone.</span>
            </div>
            <div className="input-wrapper"><label className="input-label" htmlFor="rb-from">Starts</label><input id="rb-from" className="input-field" type="date" value={form.startsOn} onChange={set('startsOn')} required /></div>
            <div className="input-wrapper"><label className="input-label" htmlFor="rb-to">Ends (optional)</label><input id="rb-to" className="input-field" type="date" value={form.endsOn} min={form.startsOn} onChange={set('endsOn')} /></div>
          </div>
          <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="input-label">Days</legend>
            <div style={{ display: 'flex', gap: 'var(--space-2, 8px)', flexWrap: 'wrap' }}>
              {DAYS.map((label, d) => (
                <label key={label} className="tiny" style={{ display: 'flex', alignItems: 'center', gap: 4, minHeight: 32 }}>
                  <input type="checkbox" checked={form.days.includes(d)} onChange={() => toggleDay(d)} /> {label}
                </label>
              ))}
            </div>
          </fieldset>
          <div><button type="submit" className="btn btn-secondary" disabled={create.isPending || form.days.length === 0}>Add bonus</button></div>
        </form>
      )}
    </section>
  );
}

function ProviderRow({ provider, editable, onSave }: { provider: DeliveryProvider; editable: boolean; onSave: (body: Partial<DeliveryProvider>) => void }) {
  const [cost, setCost] = useState(rupees(provider.maxCostPaise));
  const [eta, setEta] = useState(provider.maxEtaMinutes == null ? '' : String(provider.maxEtaMinutes));
  const dirty = cost !== rupees(provider.maxCostPaise) || eta !== (provider.maxEtaMinutes == null ? '' : String(provider.maxEtaMinutes));
  return (
    <tr>
      <td>{provider.name}</td>
      <td>
        <label className="switch">
          <input type="checkbox" className="switch-input" aria-label={`${provider.name} on`} checked={provider.isEnabled} disabled={!editable} onChange={(e) => onSave({ isEnabled: e.target.checked })} />
          <span className="switch-slider" />
        </label>
      </td>
      <td className="numeric">{provider.priority}</td>
      <td><input className="input-field" aria-label={`${provider.name} max cost`} type="number" min={0} value={cost} disabled={!editable || provider.code === 'own_fleet'} onChange={(e) => setCost(e.target.value)} style={{ maxWidth: 110 }} /></td>
      <td>
        <input className="input-field" aria-label={`${provider.name} max time`} type="number" min={0} value={eta} disabled={!editable} onChange={(e) => setEta(e.target.value)} style={{ maxWidth: 90 }} />
        {dirty && editable && <button type="button" className="btn btn-secondary btn-sm" onClick={() => onSave({ maxCostPaise: toPaise(cost), maxEtaMinutes: eta.trim() === '' ? null : Number(eta) })}>Save</button>}
      </td>
    </tr>
  );
}

function Zones({ zones, editable }: { zones: DeliveryZone[]; editable: boolean }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const blank = { name: '', city: '', centreLat: '', centreLng: '', radiusKm: '5' };
  const [form, setForm] = useState(blank);
  const create = useMutation({
    mutationFn: () => adminApi.createDeliveryZone({ name: form.name.trim(), city: form.city.trim() || null, centreLat: Number(form.centreLat), centreLng: Number(form.centreLng), radiusKm: Number(form.radiusKm), isActive: true }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['admin-delivery-zones'] }); setForm(blank); showToast('Zone added.', 'success'); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const toggle = useMutation({
    mutationFn: (z: DeliveryZone) => adminApi.updateDeliveryZone(z.id, { name: z.name, city: z.city, centreLat: z.centreLat, centreLng: z.centreLng, radiusKm: z.radiusKm, isActive: !z.isActive }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin-delivery-zones'] }),
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  return (
    <section className="card stack">
      <h2 className="admin-section-title">Zones</h2>
      <p className="tiny">Areas riders are grouped by. A zone is a centre point and a radius.</p>
      {zones.length === 0 ? <p className="tiny">No zones yet.</p> : (
        <ul className="tiny" style={{ margin: 0 }}>
          {zones.map((z) => (
            <li key={z.id}>
              {z.name}{z.city ? `, ${z.city}` : ''} · {z.radiusKm} km around {z.centreLat}, {z.centreLng} · {z.isActive ? 'on' : 'off'}
              {editable && <button type="button" className="btn btn-ghost btn-sm" onClick={() => toggle.mutate(z)}>{z.isActive ? 'Turn off' : 'Turn on'}</button>}
            </li>
          ))}
        </ul>
      )}
      {editable && (
        <form className="rewards-grid" onSubmit={(e: FormEvent) => { e.preventDefault(); create.mutate(); }}>
          <div className="input-wrapper"><label className="input-label" htmlFor="z-name">Zone name</label><input id="z-name" className="input-field" value={form.name} onChange={set('name')} required minLength={2} /></div>
          <div className="input-wrapper"><label className="input-label" htmlFor="z-city">City</label><input id="z-city" className="input-field" value={form.city} onChange={set('city')} /></div>
          <div className="input-wrapper"><label className="input-label" htmlFor="z-lat">Centre latitude</label><input id="z-lat" className="input-field" type="number" step="any" value={form.centreLat} onChange={set('centreLat')} required /></div>
          <div className="input-wrapper"><label className="input-label" htmlFor="z-lng">Centre longitude</label><input id="z-lng" className="input-field" type="number" step="any" value={form.centreLng} onChange={set('centreLng')} required /></div>
          <div className="input-wrapper"><label className="input-label" htmlFor="z-radius">Radius (km)</label><input id="z-radius" className="input-field" type="number" step="any" min={0.1} value={form.radiusKm} onChange={set('radiusKm')} required /></div>
          <div className="input-wrapper" style={{ alignSelf: 'end' }}><button type="submit" className="btn btn-secondary" disabled={create.isPending}>Add zone</button></div>
        </form>
      )}
    </section>
  );
}

// ── Riders ──────────────────────────────────────────────────────────────────

const RIDER_TONE: Record<string, string> = { applied: 'badge-warning', approved: 'badge-success', rejected: 'badge-danger', suspended: 'badge-danger' };

export function RidersPage({ can }: { can: Can }) {
  const [tab, setTab] = useState<"riders" | "pay">("riders");
  return (
    <div>
      <PageHeader
        title="Riders"
        subtitle="Applications, approvals, who is online, and weekly pay."
      />
      {can("payouts.manage") && (
        <SubTabs
          value={tab}
          onChange={setTab}
          options={[
            { value: "riders", label: "Riders" },
            { value: "pay", label: "Weekly pay" },
          ]}
        />
      )}
      {tab === "pay" ? <RiderStatements /> : <RiderList can={can} />}
    </div>
  );
}

function RiderList({ can }: { can: Can }) {
  const [status, setStatus] = useState('applied');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['admin-riders', status, search.trim(), page],
    queryFn: () => adminApi.riders({ status: status || undefined, search: search.trim() || undefined, page }),
  });
  const rows: AdminRider[] = list.data?.data.riders ?? [];
  return (
    <div>
      <div className="filters-bar">
        <div className="input-wrapper">
          <label className="input-label" htmlFor="rd-status">Status</label>
          <select id="rd-status" className="input-field" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="applied">Waiting for approval</option>
            <option value="approved">Approved</option>
            <option value="suspended">Suspended</option>
            <option value="rejected">Not approved</option>
            <option value="">All</option>
          </select>
        </div>
        <div className="input-wrapper" style={{ flex: 1, minWidth: 220 }}>
          <label className="input-label" htmlFor="rd-search">Name or phone</label>
          <input id="rd-search" className="input-field" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
        </div>
      </div>
      {list.isLoading ? <Spinner large /> : list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : rows.length === 0 ? (
        <EmptyState icon={<IconUser size={32} />} title="No riders here" description="Riders apply in the rider app. Approve them here once their documents are in." action={<a href="/v2/rider" target="_blank" rel="noreferrer" className="btn btn-secondary">Open the rider app</a>} />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Rider</th><th>Vehicle</th><th>Status</th><th>Now</th><th>Documents</th><th /></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <td>{r.fullName}<div className="tiny">{r.phone}</div></td>
                <td>{r.vehicleType}{r.vehicleNumber ? <div className="tiny">{r.vehicleNumber}</div> : null}</td>
                <td><span className={`badge ${RIDER_TONE[r.status] ?? ''}`}>{r.statusLabel}</span></td>
                <td>{r.onDelivery ? 'On a delivery' : r.isOnline ? 'Online' : 'Offline'}</td>
                <td>{r.missingDocuments.length ? <span className="tiny">{r.missingDocuments.length} missing</span> : 'Complete'}</td>
                <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(r.id)}>Open</button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <Pagination meta={list.data?.meta} onPage={setPage} />
      {open && <RiderModal id={open} can={can} onClose={() => setOpen(null)} />}
    </div>
  );
}

function RiderModal({ id, can, onClose }: { id: string; can: Can; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const detail = useQuery({ queryKey: ['admin-rider', id], queryFn: () => adminApi.rider(id) });
  const [reason, setReason] = useState('');
  const [reference, setReference] = useState('');
  // Once weekly pay is on, it is the only place to pay from: two amounts for one rider invite paying the wrong one.
  const weekly = useQuery({
    queryKey: ["admin-rider-statements", "last", 1],
    queryFn: () => adminApi.riderStatements({ page: 1 }),
    enabled: can("payouts.manage"),
  });
  const weeklyReady = weekly.data?.data.ready;
  const [fix, setFix] = useState({ amount: '', note: '', key: crypto.randomUUID() });
  const refresh = (data: unknown) => {
    queryClient.setQueryData(['admin-rider', id], data);
    for (const k of ['admin-riders', 'admin-delivery-summary', 'admin-log', 'admin-rider-statements', 'admin-rider-statement']) queryClient.invalidateQueries({ queryKey: [k] });
  };
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject' | 'suspend' | 'reinstate') => adminApi.decideRider(id, decision, reason.trim() || undefined),
    onSuccess: (d) => { refresh(d); setReason(''); showToast(`${d.rider.fullName}: ${d.rider.statusLabel}.`, 'success'); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const payout = useMutation({
    mutationFn: () => adminApi.recordRiderPayout(id, { reference: reference.trim() }),
    onSuccess: (d) => { refresh(d); setReference(''); showToast('Payout recorded.', 'success'); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const correction = useMutation({
    mutationFn: () => adminApi.adjustRiderEarnings(id, { amountPaise: toPaise(fix.amount) ?? 0, note: fix.note.trim(), key: fix.key }),
    onSuccess: (d) => { refresh(d); setFix({ amount: '', note: '', key: crypto.randomUUID() }); showToast('Correction added to the rider’s pay.', 'success'); },
    onError: (e) => showToast(errorMessage(e), 'error'),
  });
  const fixOk = (toPaise(fix.amount) ?? 0) !== 0 && fix.note.trim().length >= 3;
  const openDoc = async (docId: string) => {
    try {
      const { url } = await adminApi.riderDocumentUrl(id, docId);
      window.open(url, '_blank', 'noopener');
    } catch (e) {
      showToast(errorMessage(e), 'error');
    }
  };

  const d = detail.data;
  const r = d?.rider;
  const needsReason = (decision: string) => decision !== 'approve' && reason.trim().length < 3;
  const choices: ['approve' | 'reject' | 'suspend' | 'reinstate', string, string][] = r ? ([
    ['approve', 'Approve', 'btn-success'], ['reject', 'Do not approve', 'btn-danger'], ['suspend', 'Suspend', 'btn-danger'], ['reinstate', 'Reinstate', 'btn-success'],
  ] as const).filter(([decision]) => ({ approve: ['applied', 'rejected'], reject: ['applied'], suspend: ['approved'], reinstate: ['suspended'] }[decision]).includes(r.status)) as never : [];

  return (
    <Modal title={r ? r.fullName : 'Rider'} size="lg" onClose={onClose} busy={decide.isPending || payout.isPending}>
      {detail.isLoading ? <Spinner /> : detail.error || !d || !r ? <ErrorState error={detail.error} onRetry={() => detail.refetch()} /> : (
        <div className="stack">
          <div className="detail-row"><span className="detail-label">Status</span><span><span className={`badge ${RIDER_TONE[r.status] ?? ''}`}>{r.statusLabel}</span>{r.statusReason ? ` · ${r.statusReason}` : ''}</span></div>
          <div className="detail-row"><span className="detail-label">Contact</span><span>{r.phone}{r.email ? ` · ${r.email}` : ''}</span></div>
          <div className="detail-row"><span className="detail-label">Vehicle</span><span>{r.vehicleType}{r.vehicleNumber ? ` · ${r.vehicleNumber}` : ''}</span></div>
          <div className="detail-row"><span className="detail-label">Emergency contact</span><span>{r.emergencyContactName ?? '—'}{r.emergencyContactPhone ? ` · ${r.emergencyContactPhone}` : ''}</span></div>

          <h3 className="admin-section-title">Documents</h3>
          {d.documents.length === 0 ? <p className="tiny">None uploaded yet.</p> : (
            <ul className="tiny" style={{ margin: 0 }}>
              {d.documents.map((doc) => (
                <li key={doc.id}>{doc.label} · {formatDateTime(doc.uploadedAt)} {can('riders.manage') && <button type="button" className="btn btn-ghost btn-sm" onClick={() => openDoc(doc.id)}>View</button>}</li>
              ))}
            </ul>
          )}
          {r.missingDocuments.length > 0 && <p className="tiny">Still missing: {r.missingDocuments.join(', ').replace(/_/g, ' ')}</p>}

          {can('riders.manage') && choices.length > 0 && (
            <div className="stack">
              <div className="input-wrapper">
                <label className="input-label" htmlFor="rd-reason">Reason (needed to refuse, suspend or reinstate)</label>
                <input id="rd-reason" className="input-field" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
              </div>
              <div style={{ display: 'flex', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
                {choices.map(([decision, label, style]) => (
                  <button key={decision} type="button" className={`btn ${style}`} disabled={decide.isPending || needsReason(decision)} onClick={() => decide.mutate(decision)}>{label}</button>
                ))}
              </div>
            </div>
          )}

          <h3 className="admin-section-title">Earnings</h3>
          <div className="metric-grid">
            <Tile label="Owed now" value={formatPaise(d.earnings.summary.unpaidPaise)} />
            <Tile label="Paid so far" value={formatPaise(d.earnings.summary.paidPaise)} />
            <Tile label="Trips" value={d.earnings.summary.deliveries} />
          </div>
          {weeklyReady && <p className="tiny">Pay riders from the Weekly pay tab.</p>}
          {can('payouts.manage') && weeklyReady === false && d.earnings.summary.unpaidPaise > 0 && (
            <form className="filters-bar" onSubmit={(e: FormEvent) => { e.preventDefault(); if (reference.trim().length >= 3) payout.mutate(); }}>
              <div className="input-wrapper" style={{ flex: 1 }}>
                <label className="input-label" htmlFor="rd-ref">Paid {formatPaise(d.earnings.summary.unpaidPaise)} — payment reference (UPI / bank)</label>
                <input id="rd-ref" className="input-field" value={reference} maxLength={120} onChange={(e) => setReference(e.target.value)} />
              </div>
              <button type="submit" className="btn btn-primary" disabled={reference.trim().length < 3 || payout.isPending}>Record payout</button>
            </form>
          )}
          {d.earnings.payouts.length > 0 && (
            <ul className="tiny" style={{ margin: 0 }}>
              {d.earnings.payouts.map((p) => <li key={p.id}>{formatDateTime(p.at)} · {formatPaise(p.amountPaise)} for {p.earningsCount} trips · ref {p.reference}</li>)}
            </ul>
          )}
          {can('payouts.manage') && (
            <details>
              <summary className="tiny">Correct this rider’s pay</summary>
              <form className="filters-bar" onSubmit={(e: FormEvent) => { e.preventDefault(); if (fixOk) correction.mutate(); }}>
                <div className="input-wrapper">
                  <label className="input-label" htmlFor="rd-fix-amount">Amount (₹, minus to take back)</label>
                  <input id="rd-fix-amount" className="input-field" type="number" step="0.01" value={fix.amount} onChange={(e) => setFix({ ...fix, amount: e.target.value })} style={{ maxWidth: 140 }} />
                </div>
                <div className="input-wrapper" style={{ flex: 1 }}>
                  <label className="input-label" htmlFor="rd-fix-note">Reason (the rider sees it)</label>
                  <input id="rd-fix-note" className="input-field" value={fix.note} maxLength={300} onChange={(e) => setFix({ ...fix, note: e.target.value })} />
                </div>
                <button type="submit" className="btn btn-secondary" disabled={!fixOk || correction.isPending}>Add correction</button>
              </form>
              <p className="tiny">Pay lines are never edited; a correction is a new line, counted in the week it is made.</p>
            </details>
          )}
        </div>
      )}
    </Modal>
  );
}

