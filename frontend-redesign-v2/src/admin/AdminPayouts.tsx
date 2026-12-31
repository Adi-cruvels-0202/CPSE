import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "@/merchant/api/client";
import { useToast } from "@/merchant/hooks/useToast";
import { formatPaise, paiseToRupees, rupeesToPaise } from "@/merchant/lib/money";
import {
  EmptyState,
  ErrorState,
  Modal,
  PageHeader,
  Pagination,
  Spinner,
  SubTabs,
  formatDateTime,
  newIdempotencyKey,
} from "@/merchant/components/common/ui";
import { PAYOUT_BADGE } from "@/merchant/features/tools/PayoutsPage";
import { IconTag } from "@/merchant/components/icons/Icons";
import { adminApi, type AdminPayoutShop, type PayoutSettings } from "./adminApi";

/**
 * Admin → Payouts (migration 0070): what CPSE owes shops for online orders,
 * approving where they are paid, and the transfers. Payouts run by themselves
 * once switched on; this is for the rules and for what needs a person.
 */

const FILTERS = [
  { value: "all", label: "All shops" },
  { value: "attention", label: "Needs attention" },
  { value: "approve", label: "Accounts to approve" },
  { value: "due", label: "Money ready" },
  { value: "no_account", label: "No account" },
  { value: "paused", label: "Paused" },
];

/** "2.5" → 250. Anything that is not a percentage from 0 to 50 → null. */
const toBps = (text: string) =>
  /^\d{1,2}(\.\d{0,2})?$/.test(text.trim()) && Number(text) <= 50
    ? Math.round(Number(text) * 100)
    : null;

const refreshAll = (queryClient: ReturnType<typeof useQueryClient>) => {
  for (const key of ["admin-payouts", "admin-log", "admin-alerts"])
    queryClient.invalidateQueries({ queryKey: [key] });
};

export function PayoutsAdminPage() {
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const overview = useQuery({
    queryKey: ["admin-payouts", "overview"],
    queryFn: () => adminApi.payoutOverview(),
  });
  const ready = overview.data?.ready === true;
  const list = useQuery({
    queryKey: ["admin-payouts", "shops", filter, search, page],
    queryFn: () => adminApi.payoutShops({ filter, search: search.trim() || undefined, page }),
    enabled: ready,
  });
  const o = overview.data;
  if (overview.isLoading) return <Spinner large />;
  if (overview.error || !o)
    return <ErrorState error={overview.error} onRetry={() => overview.refetch()} />;
  if (!o.ready)
    return (
      <EmptyState
        icon={<IconTag size={32} />}
        title="Payouts are not on yet"
        description="They need database update 0070."
      />
    );
  const shops = list.data?.data.shops ?? [];
  return (
    <div>
      <PageHeader
        title="Payouts"
        subtitle="What CPSE owes shops for orders paid online, and sending it to them."
        actions={
          <button type="button" className="btn btn-secondary" onClick={() => setSettings(true)}>
            Payout rules
          </button>
        }
      />
      <div className="stack">
        <p role="status">
          <span className={`badge ${o.settings.isEnabled ? "badge-success" : "badge-neutral"}`}>
            {o.settings.isEnabled ? "Payouts are on" : "Payouts are off"}
          </span>{" "}
          <span className={`badge ${o.testMode ? "badge-warning" : "badge-info"}`}>
            {o.testMode ? "Test mode: no real money moves" : "Real money"}
          </span>
        </p>
        <div className="metric-grid">
          <Tile label="Owed to shops" value={formatPaise(o.totals.owedPaise)} />
          <Tile label="On its way" value={formatPaise(o.totals.onTheWayPaise)} />
          <Tile label="Paid in 30 days" value={formatPaise(o.totals.paid30DaysPaise)} />
          <Tile label="Commission in 30 days" value={formatPaise(o.totals.commission30DaysPaise)} />
          <Tile
            label="Tax on commission in 30 days"
            value={formatPaise(o.totals.commissionTax30DaysPaise)}
          />
          <Tile label="Accounts to approve" value={String(o.totals.accountsWaiting)} />
          <Tile label="Need attention" value={String(o.totals.needsAttention)} />
        </div>
        {o.totals.heldOrders > 0 && <HeldOrders />}
        <div>
          <SubTabs
            value={filter}
            options={FILTERS}
            onChange={(v) => {
              setFilter(v);
              setPage(1);
            }}
          />
          <div className="filters-bar">
            <input
              className="input-field"
              aria-label="Search shops"
              placeholder="Search shops"
              value={search}
              maxLength={80}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>
          {list.isLoading ? (
            <Spinner />
          ) : list.error ? (
            <ErrorState error={list.error} onRetry={() => list.refetch()} />
          ) : shops.length === 0 ? (
            <EmptyState
              icon={<IconTag size={32} />}
              title="No shops here"
              description="A shop appears once it adds an account or completes an order paid online."
            />
          ) : (
            <div className="table-container table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>Shop</th>
                    <th>Owed</th>
                    <th>Ready now</th>
                    <th>Paid to</th>
                    <th>Last payout</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {shops.map((s) => (
                    <tr key={s.store.id}>
                      <td>
                        {s.store.name}
                        <div className="tiny">
                          {s.store.city}
                          {s.isPaused && <span className="badge badge-warning">Paused</span>}
                          {s.needsAttention && (
                            <span className="badge badge-danger">Needs attention</span>
                          )}
                        </div>
                      </td>
                      <td>{formatPaise(s.owedPaise)}</td>
                      <td>{formatPaise(Math.max(0, s.availablePaise))}</td>
                      <td>
                        {s.account ?? <span className="muted">No account</span>}
                        {s.accountWaiting && (
                          <div>
                            <span className="badge badge-warning">New one to approve</span>
                          </div>
                        )}
                      </td>
                      <td>
                        {s.lastPayout ? (
                          <>
                            <span className={`badge ${PAYOUT_BADGE[s.lastPayout.status]}`}>
                              {s.lastPayout.statusLabel}
                            </span>
                            <div className="tiny">{formatDateTime(s.lastPayout.at)}</div>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          aria-label={`Open ${s.store.name}’s payouts`}
                          onClick={() => setOpen(s.store.id)}
                        >
                          Open
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Pagination meta={list.data?.meta} onPage={setPage} />
        </div>
      </div>
      {settings && (
        <SettingsModal
          settings={o.settings}
          testMode={o.testMode}
          onClose={() => setSettings(false)}
        />
      )}
      {open && <ShopModal storeId={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="metric-tile">
      <div className="metric__label">{label}</div>
      <div className="metric__value">{value}</div>
    </div>
  );
}

function SettingsModal({
  settings,
  testMode,
  onClose,
}: {
  settings: PayoutSettings;
  testMode: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [isEnabled, setEnabled] = useState(settings.isEnabled);
  const [commission, setCommission] = useState(String(settings.commissionBps / 100));
  const [tax, setTax] = useState(String(settings.commissionTaxBps / 100));
  const [hold, setHold] = useState(String(settings.holdDays));
  const [min, setMin] = useState(paiseToRupees(settings.minPayoutPaise));
  const bps = toBps(commission);
  const taxBps = toBps(tax);
  const holdDays = /^\d{1,2}$/.test(hold.trim()) && Number(hold) <= 30 ? Number(hold) : null;
  const minPaise = rupeesToPaise(min);
  const valid =
    bps !== null &&
    taxBps !== null &&
    holdDays !== null &&
    minPaise !== null &&
    minPaise >= 100 &&
    minPaise <= 10_000_000;
  const save = useMutation({
    mutationFn: () =>
      adminApi.savePayoutSettings({
        isEnabled,
        commissionBps: bps!,
        commissionTaxBps: taxBps!,
        holdDays: holdDays!,
        minPayoutPaise: minPaise!,
      }),
    onSuccess: () => {
      refreshAll(queryClient);
      showToast("Payout rules saved.", "success");
      onClose();
    },
    onError: (e) => showToast(errorMessage(e), "error"),
  });
  return (
    <Modal title="Payout rules" onClose={onClose} busy={save.isPending}>
      <form
        className="stack"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (valid && !save.isPending) save.mutate();
        }}
      >
        <label>
          <input
            type="checkbox"
            checked={isEnabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />{" "}
          Send payouts to shops
        </label>
        {isEnabled && !settings.isEnabled && (
          <p role="status">
            {testMode
              ? "Test mode: no real money will move."
              : "Shops will be sent real money by themselves, every night at 12."}{" "}
            {!settings.startsAt && "Only orders completed from now on are counted."}
          </p>
        )}
        <div className="input-wrapper">
          <label className="input-label" htmlFor="ps-commission">
            CPSE commission (% of goods, 0 to 50)
          </label>
          <input
            id="ps-commission"
            className="input-field"
            inputMode="decimal"
            value={commission}
            onChange={(e) => setCommission(e.target.value)}
          />
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="ps-tax">
            Tax on the commission (%, 0 to 50)
          </label>
          <input
            id="ps-tax"
            className="input-field"
            inputMode="decimal"
            value={tax}
            onChange={(e) => setTax(e.target.value)}
          />
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="ps-hold">
            Extra days to wait (0 = paid at 12 the same night)
          </label>
          <input
            id="ps-hold"
            className="input-field"
            inputMode="numeric"
            value={hold}
            onChange={(e) => setHold(e.target.value)}
          />
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="ps-min">
            Smallest payout (₹)
          </label>
          <input
            id="ps-min"
            className="input-field"
            inputMode="decimal"
            value={min}
            onChange={(e) => setMin(e.target.value)}
          />
        </div>
        <p className="tiny">
          Changes apply to orders completed from now on; orders already counted keep their terms.
        </p>
        <button type="submit" className="btn btn-primary" disabled={!valid || save.isPending}>
          {save.isPending ? "Saving…" : "Save rules"}
        </button>
      </form>
    </Modal>
  );
}

function ShopModal({ storeId, onClose }: { storeId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [confirming, setConfirming] = useState(false);
  const key = ["admin-payouts", "shop", storeId];
  const query = useQuery({ queryKey: key, queryFn: () => adminApi.payoutShop(storeId) });
  const act = useMutation({
    mutationFn: ({ run }: { run: () => Promise<AdminPayoutShop>; done: string }) => run(),
    onSuccess: (data, { done }) => {
      queryClient.setQueryData(key, data);
      refreshAll(queryClient);
      setConfirming(false);
      showToast(done, "success");
    },
    onError: (e) => {
      setConfirming(false);
      showToast(errorMessage(e), "error");
      query.refetch();
    },
  });
  const d = query.data;
  const flagged = d?.payouts.find((p) => p.reviewNote);
  const busy = act.isPending;
  return (
    <Modal title={d?.store.name ?? "Shop payouts"} size="lg" onClose={onClose} busy={busy}>
      {query.isLoading ? (
        <Spinner />
      ) : !d ? (
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : (
        <div className="stack">
          {d.testMode && (
            <div>
              <span className="badge badge-warning">Test mode: no real money moves</span>
            </div>
          )}
          <div className="detail-row">
            <span className="detail-label">Owed in all</span>
            <span>{formatPaise(d.balance.owedPaise)}</span>
          </div>
          <div className="detail-row">
            <span className="detail-label">Ready to pay</span>
            <strong>{formatPaise(d.balance.availablePaise)}</strong>
          </div>
          <div className="detail-row">
            <span className="detail-label">On its way</span>
            <span>{formatPaise(d.balance.onTheWayPaise)}</span>
          </div>

          {flagged && (
            <div role="alert" className="stack">
              <p>
                <span className="badge badge-danger">Check this</span>{" "}
                {formatPaise(flagged.amountPaise)} from {formatDateTime(flagged.createdAt)}:{" "}
                {flagged.reviewNote} Nothing more is paid to this shop until you say which.
              </p>
              <ReviewForm
                busy={busy}
                onSubmit={(body) =>
                  act.mutate({
                    run: () => adminApi.reviewPayout(flagged.id, body),
                    done: "Marked as checked.",
                  })
                }
              />
            </div>
          )}

          <h3 className="admin-section-title">Payout account</h3>
          {d.account ? (
            <p>
              {d.account.masked} · {d.account.holderName}{" "}
              <span className="badge badge-success">In use</span>
            </p>
          ) : (
            <p className="muted">No approved account.</p>
          )}
          {d.pendingAccount && (
            <div className="stack">
              <p>
                <strong>{d.pendingAccount.masked}</strong> · {d.pendingAccount.holderName}
                {d.pendingAccount.ifsc ? ` · ${d.pendingAccount.ifsc}` : ""}{" "}
                <span className="badge badge-warning">To approve</span>
              </p>
              <p className="tiny">
                Verified as {d.verifiedNames.legalName ?? "—"}, owner{" "}
                {d.verifiedNames.ownerName ?? "—"}. The names should match.
              </p>
              <div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() =>
                    act.mutate({
                      run: () => adminApi.approvePayoutAccount(d.pendingAccount!.id),
                      done: "Account approved.",
                    })
                  }
                >
                  Approve account
                </button>
              </div>
              <ReasonForm
                id="ap-reject"
                label="Or say why not (the shop sees this)"
                submit="Refuse account"
                busy={busy}
                onSubmit={(reason) =>
                  act.mutate({
                    run: () => adminApi.rejectPayoutAccount(d.pendingAccount!.id, reason),
                    done: "Account refused.",
                  })
                }
              />
            </div>
          )}

          {d.payNowPaise >= 100 && d.account && !flagged && d.balance.onTheWayPaise === 0 && (
            <div className="filters-bar">
              {confirming ? (
                <>
                  <span>
                    Send {formatPaise(d.payNowPaise)} to {d.account.masked} now?
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() =>
                      act.mutate({
                        run: () => adminApi.payShop(storeId, d.payNowPaise),
                        done: "Payout started.",
                      })
                    }
                  >
                    Yes, send it
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() => setConfirming(false)}
                  >
                    No
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setConfirming(true)}
                >
                  Pay {formatPaise(d.payNowPaise)} now
                </button>
              )}
            </div>
          )}

          <h3 className="admin-section-title">Payouts</h3>
          {d.payouts.length === 0 ? (
            <p className="tiny">None yet.</p>
          ) : (
            <ul className="admin-log">
              {d.payouts.map((p) => (
                <li key={p.id}>
                  <strong>{formatPaise(p.amountPaise)}</strong> to {p.account?.masked ?? "—"}{" "}
                  <span className={`badge ${PAYOUT_BADGE[p.status]}`}>{p.statusLabel}</span>
                  {p.failureReason && <div className="tiny">{p.failureReason}</div>}
                  <div className="tiny">
                    {formatDateTime(p.createdAt)}
                    {p.source === "admin" ? " · started by an admin" : ""}
                    {p.bankReference ? ` · bank ref ${p.bankReference}` : ""}
                    {p.partnerReference ? ` · ${p.partnerReference}` : ""}
                  </div>
                </li>
              ))}
            </ul>
          )}

          <TermsForm
            key={`${d.terms.commissionBps}-${d.terms.isPaused}`}
            shop={d}
            busy={busy}
            onSave={(body) =>
              act.mutate({
                run: () => adminApi.savePayoutTerms(storeId, body),
                done: "Terms saved.",
              })
            }
          />
          <CorrectionForm
            busy={busy}
            onSave={(body) =>
              act.mutate({
                run: () => adminApi.adjustPayable(storeId, body),
                done: "Correction added.",
              })
            }
          />

          <h3 className="admin-section-title">Last lines</h3>
          {d.lines.length === 0 ? (
            <p className="tiny">Nothing counted yet.</p>
          ) : (
            <div className="table-container table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>What</th>
                    <th>Amount</th>
                    <th>Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {d.lines.map((l) => (
                    <tr key={l.id}>
                      <td>{formatDateTime(l.at)}</td>
                      <td>
                        {l.label}
                        {l.order?.orderNumber ? ` · ${l.order.orderNumber}` : ""}
                        {l.note && <div className="tiny">{l.note}</div>}
                      </td>
                      <td>{formatPaise(l.amountPaise)}</td>
                      <td>{formatPaise(l.balanceAfterPaise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function ReasonForm({
  id,
  label,
  submit,
  busy,
  onSubmit,
}: {
  id: string;
  label: string;
  submit: string;
  busy: boolean;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const ok = reason.trim().length >= 3;
  return (
    <form
      className="filters-bar"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) onSubmit(reason.trim());
      }}
    >
      <div className="input-wrapper" style={{ flex: 1 }}>
        <label className="input-label" htmlFor={id}>
          {label}
        </label>
        <input
          id={id}
          className="input-field"
          value={reason}
          maxLength={300}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>
      <button type="submit" className="btn btn-secondary btn-sm" disabled={!ok || busy}>
        {submit}
      </button>
    </form>
  );
}

function ReviewForm({
  busy,
  onSubmit,
}: {
  busy: boolean;
  onSubmit: (body: { wasPaid: boolean; note: string }) => void;
}) {
  const [wasPaid, setWasPaid] = useState<boolean | null>(null);
  return (
    <div className="stack">
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="input-label">What does the payout partner say?</legend>
        <label style={{ display: "block" }}>
          <input
            type="radio"
            name="ap-outcome"
            checked={wasPaid === true}
            onChange={() => setWasPaid(true)}
          />{" "}
          The shop was paid. This amount is no longer owed.
        </label>
        <label style={{ display: "block" }}>
          <input
            type="radio"
            name="ap-outcome"
            checked={wasPaid === false}
            onChange={() => setWasPaid(false)}
          />{" "}
          The shop was not paid. This amount is still owed.
        </label>
      </fieldset>
      <ReasonForm
        id="ap-review"
        label="How do you know?"
        submit="Mark as checked"
        busy={busy || wasPaid === null}
        onSubmit={(note) => onSubmit({ wasPaid: wasPaid!, note })}
      />
    </div>
  );
}

/** Finished orders the job could not count. Rare; each needs a person. */
function HeldOrders() {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ["admin-payouts", "holds", page],
    queryFn: () => adminApi.payoutHolds(page),
  });
  const settle = useMutation({
    mutationFn: ({ orderId, note }: { orderId: string; note: string }) =>
      adminApi.settlePayoutHold(orderId, note),
    onSuccess: () => {
      refreshAll(queryClient);
      showToast("Order settled.", "success");
    },
    onError: (e) => showToast(errorMessage(e), "error"),
  });
  if (query.isLoading) return <Spinner />;
  if (query.error || !query.data)
    return <ErrorState error={query.error} onRetry={() => query.refetch()} />;
  return (
    <section>
      <h2 className="admin-section-title">Orders that could not be counted</h2>
      <p className="tiny">
        Each is tried again every few hours. To deal with one yourself, first add what the shop is
        owed as a correction on that shop, then settle it here. It is not counted again.
      </p>
      <ul className="admin-log">
        {query.data.data.holds.map((h) => (
          <li key={h.order.id}>
            <strong>{h.order.orderNumber ?? "Order"}</strong> · {h.store.name} ·{" "}
            {formatPaise(h.order.totalPaise)}
            <div className="tiny">
              {h.why} Since {formatDateTime(h.since)}.
            </div>
            <ReasonForm
              id={`ah-${h.order.id}`}
              label="What did you do?"
              submit="Settle"
              busy={settle.isPending}
              onSubmit={(note) => settle.mutate({ orderId: h.order.id, note })}
            />
          </li>
        ))}
      </ul>
      <Pagination meta={query.data.meta} onPage={setPage} />
    </section>
  );
}

function TermsForm({
  shop,
  busy,
  onSave,
}: {
  shop: AdminPayoutShop;
  busy: boolean;
  onSave: (body: { commissionBps: number | null; isPaused: boolean; reason: string }) => void;
}) {
  const [own, setOwn] = useState(
    shop.terms.commissionBps === null ? "" : String(shop.terms.commissionBps / 100),
  );
  const [isPaused, setPaused] = useState(shop.terms.isPaused);
  const bps = own.trim() === "" ? null : toBps(own);
  const bad = own.trim() !== "" && bps === null;
  return (
    <section className="stack">
      <h3 className="admin-section-title">Terms for this shop</h3>
      <div className="input-wrapper">
        <label className="input-label" htmlFor="at-commission">
          Commission % (empty: the platform’s {shop.terms.platformCommissionBps / 100}%)
        </label>
        <input
          id="at-commission"
          className="input-field"
          inputMode="decimal"
          value={own}
          onChange={(e) => setOwn(e.target.value)}
        />
        {bad && (
          <p role="alert" className="input-error">
            Enter a percentage from 0 to 50.
          </p>
        )}
      </div>
      <label>
        <input type="checkbox" checked={isPaused} onChange={(e) => setPaused(e.target.checked)} />{" "}
        Pause payouts to this shop
      </label>
      <ReasonForm
        id="at-reason"
        label={isPaused ? "Why (the shop sees this)" : "Why"}
        submit="Save terms"
        busy={busy || bad}
        onSubmit={(reason) => onSave({ commissionBps: bps, isPaused, reason })}
      />
    </section>
  );
}

function CorrectionForm({
  busy,
  onSave,
}: {
  busy: boolean;
  onSave: (body: { amountPaise: number; note: string; key: string }) => void;
}) {
  const [direction, setDirection] = useState<"add" | "take">("take");
  const [amount, setAmount] = useState("");
  const paise = rupeesToPaise(amount);
  const ok = paise !== null && paise > 0;
  // One key per amount and direction, so a repeated click cannot count twice.
  const [key, setKey] = useState(newIdempotencyKey);
  return (
    <section className="stack">
      <h3 className="admin-section-title">Correct the balance</h3>
      <div className="filters-bar">
        <select
          className="input-field"
          aria-label="Add or take off"
          value={direction}
          onChange={(e) => {
            setDirection(e.target.value as "add" | "take");
            setKey(newIdempotencyKey());
          }}
        >
          <option value="take">Take off</option>
          <option value="add">Add</option>
        </select>
        <input
          className="input-field"
          aria-label="Amount in rupees"
          inputMode="decimal"
          placeholder="₹"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setKey(newIdempotencyKey());
          }}
        />
      </div>
      <ReasonForm
        id="ac-note"
        label="Why (the shop sees this)"
        submit="Save correction"
        busy={busy || !ok}
        onSubmit={(note) =>
          onSave({ amountPaise: direction === "add" ? paise! : -paise!, note, key })
        }
      />
    </section>
  );
}
