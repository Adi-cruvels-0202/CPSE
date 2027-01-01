import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "@/merchant/api/client";
import { useToast } from "@/merchant/hooks/useToast";
import { formatPaise } from "@/merchant/lib/money";
import { ErrorState, Modal, Spinner, formatDateTime } from "@/merchant/components/common/ui";
import { adminApi, type ShopCampaignBalance } from "./adminApi";

/**
 * Admin → Finance → what shops owe for their own coin campaigns (migration
 * 0064). Recording a collection or write-off writes one append-only row; it
 * moves no money. Each form gets its own key, so a double click or a retry
 * records it once.
 */

const owedText = (paise: number) =>
  paise > 0
    ? `${formatPaise(paise)} owed`
    : paise < 0
      ? `${formatPaise(-paise)} credit to the shop`
      : "Settled";
const KIND_LABELS: Record<string, string> = {
  collected: "Collected",
  waived: "Written off",
  credit_paid: "Credit paid back",
  correction: "Correction",
};
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
/** Rupees as typed ("12", "12.5") to paise; null when it is not a usable amount. */
const toPaise = (rupees: string) => {
  if (!/^\d+(\.\d{1,2})?$/.test(rupees.trim())) return null;
  const paise = Math.round(Number(rupees) * 100);
  return paise > 0 ? paise : null;
};

type Kind = "collected" | "waived" | "credit_paid" | "correction";
/** What a form records: its kind, a limit, and for a correction the entry it corrects. */
export type FormSpec = { kind: Kind; maxPaise: number; correctsId?: string; correcting?: string };

const COPY: Record<
  Kind,
  { title: string; button: string; done: string; hint: string; limit: string }
> = {
  collected: {
    title: "Record a collection",
    button: "Record collection",
    done: "Collection recorded.",
    hint: "Record money the shop has already paid CPSE (UPI, bank transfer). This moves no money. Don't take it out of a shop payout as well: that would collect it twice.",
    limit: "The shop owes",
  },
  waived: {
    title: "Write off",
    button: "Write off",
    done: "Written off.",
    hint: "The shop will no longer owe this amount. A wrong entry can be corrected later.",
    limit: "The shop owes",
  },
  credit_paid: {
    title: "Pay back credit",
    button: "Record payback",
    done: "Payback recorded.",
    hint: "Record money CPSE has already paid the shop for its credit. This moves no money.",
    limit: "The shop's credit is",
  },
  correction: {
    title: "Correct an entry",
    button: "Record correction",
    done: "Correction recorded.",
    hint: "Undoes part or all of the entry, for example a payment that bounced. The entry itself stays in the history.",
    limit: "What is left of the entry is",
  },
};

function SettleForm({
  shop,
  spec,
  idempotencyKey: key,
  onDone,
}: {
  shop: ShopCampaignBalance;
  spec: FormSpec;
  /** Kept by the statement until it succeeds, so a retry after a lost reply records it once. */
  idempotencyKey: string;
  onDone: (saved: boolean) => void;
}) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const { kind, maxPaise } = spec;
  const copy = COPY[kind];
  const [amount, setAmount] = useState((maxPaise / 100).toFixed(2));
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const paise = toPaise(amount);
  const tooMuch = paise !== null && paise > maxPaise;
  const needsReference = kind === "collected" || kind === "credit_paid";
  const needsNote = kind === "waived" || kind === "correction";
  const save = useMutation({
    mutationFn: () =>
      adminApi.settleShopCampaigns(shop.storeId, {
        kind,
        amountPaise: paise!,
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(spec.correctsId ? { correctsId: spec.correctsId } : {}),
        idempotencyKey: key,
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(["admin-shop-campaign-statement", shop.storeId], data);
      queryClient.invalidateQueries({ queryKey: ["admin-shop-campaign-balances"] });
      showToast(copy.done, "success");
      onDone(true);
    },
    onError: (e) => {
      showToast(errorMessage(e), "error");
      // The limits shown may be out of date (someone else recorded meanwhile).
      queryClient.invalidateQueries({ queryKey: ["admin-shop-campaign-statement", shop.storeId] });
    },
  });
  const ready =
    paise !== null &&
    !tooMuch &&
    (!needsReference || reference.trim()) &&
    (!needsNote || note.trim());
  const id = `scs-${kind}`;
  return (
    <form
      className="card stack"
      aria-label={copy.title}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (ready && !save.isPending) save.mutate();
      }}
    >
      <h3 className="admin-section-title">
        {copy.title}
        {spec.correcting ? `: ${spec.correcting}` : ""}
      </h3>
      <div className="input-wrapper">
        <label className="input-label" htmlFor={`${id}-amount`}>
          Amount (₹)
        </label>
        <input
          id={`${id}-amount`}
          className="input-field"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          aria-invalid={paise === null || tooMuch}
          required
        />
        {tooMuch && (
          <p className="tiny" role="alert">
            {copy.limit} {formatPaise(maxPaise)}: no more than that.
          </p>
        )}
      </div>
      {needsReference && (
        <div className="input-wrapper">
          <label className="input-label" htmlFor={`${id}-reference`}>
            Payment reference (UTR or receipt number)
          </label>
          <input
            id={`${id}-reference`}
            className="input-field"
            value={reference}
            maxLength={100}
            onChange={(e) => setReference(e.target.value)}
            required
          />
        </div>
      )}
      <div className="input-wrapper">
        <label className="input-label" htmlFor={`${id}-note`}>
          {needsNote ? "Why" : "Note (optional)"}
        </label>
        <input
          id={`${id}-note`}
          className="input-field"
          value={note}
          maxLength={300}
          onChange={(e) => setNote(e.target.value)}
          required={needsNote}
        />
      </div>
      <p className="tiny">{copy.hint}</p>
      <div className="filters-bar">
        <button type="submit" className="btn btn-primary" disabled={!ready || save.isPending}>
          {save.isPending ? "Saving…" : copy.button}
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => onDone(false)}
          disabled={save.isPending}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

function Statement({
  shop,
  canRecord,
  onClose,
}: {
  shop: ShopCampaignBalance;
  canRecord: boolean;
  onClose: () => void;
}) {
  const [form, setForm] = useState<FormSpec | null>(null);
  // One key per kind of entry (and entry corrected), kept across cancel and
  // reopen until it is recorded: a retry after a lost reply records it once.
  const [keys, setKeys] = useState<Record<string, string>>({});
  const formKey = form ? `${form.kind}-${form.correctsId ?? ""}` : "";
  const openForm = (spec: FormSpec) => {
    const k = `${spec.kind}-${spec.correctsId ?? ""}`;
    setKeys((all) => (all[k] ? all : { ...all, [k]: newKey() }));
    setForm(spec);
  };
  const q = useQuery({
    queryKey: ["admin-shop-campaign-statement", shop.storeId],
    queryFn: () => adminApi.shopCampaignStatement(shop.storeId),
  });
  const s = q.data;
  const balance = s?.balance ?? shop;
  const byId = new Map((s?.settlements ?? []).map((x) => [x.id, x]));
  /** What a row still has to correct: its amount less corrections of it. */
  const left = (id: string, amount: number) => {
    const row = byId.get(id);
    if (row?.kind === "waived") return row.openPaise ?? 0;
    return (
      amount -
      (s?.settlements ?? [])
        .filter((x) => x.correctsId === id)
        .reduce((n, x) => n + x.amountPaise, 0)
    );
  };
  return (
    <Modal title={`${shop.storeName}: campaign coins`} onClose={onClose} size="lg">
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : (
        s && (
          <div className="stack">
            <p>
              <strong>{owedText(balance.owedPaise)}</strong>
              <span className="tiny">
                {" "}
                · charged {formatPaise(balance.chargedPaise)} · refunded{" "}
                {formatPaise(balance.refundedPaise)} · collected{" "}
                {formatPaise(balance.collectedPaise)} · written off{" "}
                {formatPaise(balance.waivedPaise)}
                {balance.creditPaidPaise
                  ? ` · paid back ${formatPaise(balance.creditPaidPaise)}`
                  : ""}
                {balance.waiverReleasedPaise
                  ? ` · write-offs refunds made unneeded ${formatPaise(balance.waiverReleasedPaise)}`
                  : ""}
              </span>
            </p>
            {canRecord && balance.owedPaise > 0 && !form && (
              <div className="filters-bar">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => openForm({ kind: "collected", maxPaise: balance.owedPaise })}
                >
                  Record collection
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => openForm({ kind: "waived", maxPaise: balance.owedPaise })}
                >
                  Write off
                </button>
              </div>
            )}
            {canRecord && balance.owedPaise < 0 && !form && (
              <div className="filters-bar">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => openForm({ kind: "credit_paid", maxPaise: -balance.owedPaise })}
                >
                  Pay back credit
                </button>
              </div>
            )}
            {form && keys[formKey] && (
              <SettleForm
                key={formKey}
                shop={balance}
                spec={form}
                idempotencyKey={keys[formKey]}
                onDone={(saved) => {
                  if (saved) {
                    setKeys(({ [formKey]: _done, ...rest }) => rest);
                  }
                  setForm(null);
                }}
              />
            )}

            <h3 className="admin-section-title">Campaigns</h3>
            <div className="table-container table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>Campaign</th>
                    <th>Dates</th>
                    <th className="numeric">Coins given</th>
                    <th className="numeric">Charged</th>
                    <th className="numeric">Refunded</th>
                  </tr>
                </thead>
                <tbody>
                  {s.campaigns.map((c) => (
                    <tr key={c.id}>
                      <td>
                        {c.name}
                        {!c.approved ? " (not approved)" : !c.isActive ? " (paused)" : ""}
                      </td>
                      <td className="tiny">
                        {formatDateTime(c.startsAt)} – {formatDateTime(c.endsAt)}
                      </td>
                      <td className="numeric">
                        {c.coinsGiven}
                        {c.coinsTakenBack ? ` (−${c.coinsTakenBack})` : ""}
                      </td>
                      <td className="numeric">{formatPaise(c.chargedPaise)}</td>
                      <td className="numeric">{formatPaise(c.refundedPaise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h3 className="admin-section-title">Collections and write-offs</h3>
            {s.settlements.length === 0 ? (
              <p className="tiny">Nothing recorded yet.</p>
            ) : (
              <div className="table-container table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>What</th>
                      <th className="numeric">Amount</th>
                      <th>Reference / reason</th>
                      <th>By</th>
                      {canRecord && <th />}
                    </tr>
                  </thead>
                  <tbody>
                    {s.settlements.map((x) => (
                      <tr key={x.id}>
                        <td>{formatDateTime(x.at)}</td>
                        <td>
                          {KIND_LABELS[x.kind]}
                          {x.correctsId
                            ? ` (of ${formatDateTime(byId.get(x.correctsId)?.at ?? "")})`
                            : ""}
                        </td>
                        <td className="numeric">{formatPaise(x.amountPaise)}</td>
                        <td>{[x.reference, x.note].filter(Boolean).join(" · ")}</td>
                        <td>{x.recordedBy ?? "—"}</td>
                        {canRecord && (
                          <td>
                            {x.kind !== "correction" && left(x.id, x.amountPaise) > 0 && !form && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() =>
                                  openForm({
                                    kind: "correction",
                                    maxPaise: left(x.id, x.amountPaise),
                                    correctsId: x.id,
                                    correcting: `${KIND_LABELS[x.kind].toLowerCase()} ${formatPaise(x.amountPaise)} on ${formatDateTime(x.at)}`,
                                  })
                                }
                              >
                                Correct
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )
      )}
    </Modal>
  );
}

/** The section on the Finance page. */
export function ShopCampaignBalances({ canRecord }: { canRecord: boolean }) {
  const { showToast } = useToast();
  const [open, setOpen] = useState<ShopCampaignBalance | null>(null);
  const [downloading, setDownloading] = useState(false);
  const q = useQuery({
    queryKey: ["admin-shop-campaign-balances"],
    queryFn: () => adminApi.shopCampaignBalances(),
  });
  const exportCsv = async () => {
    setDownloading(true);
    try {
      const { blob, filename } = await adminApi.exportShopCampaignBalances();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename ?? "cpse-shop-campaign-balances.csv";
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      showToast(errorMessage(e), "error");
    } finally {
      setDownloading(false);
    }
  };
  const data = q.data;
  return (
    <section className="card stack">
      <h2 className="admin-section-title">Shop campaigns: what shops owe</h2>
      <p className="tiny" style={{ margin: 0 }}>
        Coins a shop's own campaigns gave customers, at the coin value then, less coins refunds took
        back and what CPSE has collected or written off. All time, not just the dates above. A
        credit means refunds came after a collection; it comes off what the shop owes next.
      </p>
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : !data?.ready ? (
        <p className="tiny" role="status">
          Needs database update 0064. Ask the project owner to apply it.
        </p>
      ) : data.shops.length === 0 ? (
        <p className="tiny">No shop has run a paid campaign yet.</p>
      ) : (
        <>
          <p>
            <strong>{formatPaise(data.totals.owedPaise)}</strong> owed by shops
            {data.totals.creditPaise
              ? ` · ${formatPaise(data.totals.creditPaise)} credit to shops`
              : ""}{" "}
            · collected so far {formatPaise(data.totals.collectedPaise)}
            {data.totals.waivedPaise
              ? ` · written off ${formatPaise(data.totals.waivedPaise)}`
              : ""}
          </p>
          <div className="table-container table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Shop</th>
                  <th className="numeric">Charged</th>
                  <th className="numeric">Refunded</th>
                  <th className="numeric">Collected</th>
                  <th className="numeric">Written off</th>
                  <th className="numeric">Balance</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.shops.map((shop) => (
                  <tr key={shop.storeId}>
                    <td>{shop.storeName}</td>
                    <td className="numeric">{formatPaise(shop.chargedPaise)}</td>
                    <td className="numeric">{formatPaise(shop.refundedPaise)}</td>
                    <td className="numeric">{formatPaise(shop.collectedPaise)}</td>
                    <td className="numeric">{formatPaise(shop.waivedPaise)}</td>
                    <td className="numeric">{owedText(shop.owedPaise)}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setOpen(shop)}
                        aria-label={`Open ${shop.storeName}`}
                      >
                        Open
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={exportCsv}
              disabled={downloading}
            >
              {downloading ? "Preparing…" : "Download balances"}
            </button>
          </div>
        </>
      )}
      {open && <Statement shop={open} canRecord={canRecord} onClose={() => setOpen(null)} />}
    </section>
  );
}
