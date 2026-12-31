import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { payoutApi, type PayoutAccount, type PayoutAccountInput } from "../../api/ops";
import { errorMessage } from "../../api/client";
import { useActiveStore } from "../../hooks/useStore";
import { useToast } from "../../hooks/useToast";
import { formatPaise } from "../../lib/money";
import {
  EmptyState,
  ErrorState,
  Modal,
  NoStore,
  PageHeader,
  Pagination,
  Spinner,
  SubTabs,
  formatDateTime,
} from "../../components/common/ui";
import { IconRefresh } from "../../components/icons/Icons";

/**
 * What CPSE owes this shop for orders paid online, and the transfers that paid
 * it (migration 0070). Cash and khata orders are not here: the shop has that
 * money already.
 */

export const PAYOUT_BADGE = {
  queued: "badge-warning",
  processing: "badge-info",
  paid: "badge-success",
  failed: "badge-danger",
  reversed: "badge-danger",
} as const;

export default function PayoutsPage() {
  const { activeStoreId } = useActiveStore();
  const [tab, setTab] = useState<"payouts" | "statement">("payouts");
  const [editing, setEditing] = useState(false);
  const query = useQuery({
    queryKey: ["payouts", activeStoreId, "summary"],
    queryFn: () => payoutApi.summary(activeStoreId!),
    enabled: !!activeStoreId,
  });
  if (!activeStoreId) return <NoStore title="Payouts" />;
  const s = query.data;

  return (
    <div>
      <PageHeader
        title="Payouts"
        subtitle="Money from orders your customers paid for online, sent to your account by CPSE."
      />
      {query.isLoading ? (
        <Spinner large />
      ) : query.error || !s ? (
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : !s.ready ? (
        <EmptyState
          icon={<IconRefresh size={32} />}
          title="Payouts are not available yet"
          description="CPSE is still setting them up. Nothing you need to do."
        />
      ) : (
        <div className="stack">
          {s.testMode && (
            <p role="status">
              <span className="badge badge-warning">Test mode</span> These are practice figures. No
              real money moves.
            </p>
          )}
          <div className="metric-grid">
            <Tile
              label="Ready to be paid"
              value={formatPaise(Math.max(0, s.balance.availablePaise))}
            />
            <Tile
              label={
                !s.terms.isEnabled || s.terms.isPaused
                  ? "Waiting"
                  : s.terms.holdDays === 0
                    ? "Due at midnight"
                    : `Waiting (${s.terms.holdDays} more ${s.terms.holdDays === 1 ? "day" : "days"} after midnight)`
              }
              value={formatPaise(Math.max(0, s.balance.heldPaise))}
            />
            <Tile label="On its way" value={formatPaise(s.balance.onTheWayPaise)} />
          </div>
          {s.balance.owedPaise < 0 && (
            <p role="status">
              {formatPaise(-s.balance.owedPaise)} was paid to you too much. It is taken off your
              next orders.
            </p>
          )}
          <p className="muted">
            {s.terms.isPaused
              ? `Payouts are paused by CPSE: ${s.terms.pauseReason}`
              : !s.terms.isEnabled
                ? "CPSE is not sending payouts at the moment. What you are owed is kept here."
                : `Settled every night around 12, when at least ${formatPaise(s.terms.minPayoutPaise)} is ready.`}{" "}
            {s.terms.commissionBps > 0
              ? `CPSE’s commission is ${s.terms.commissionBps / 100}% of the goods, before tax and delivery${s.terms.commissionTaxBps > 0 ? `, plus ${s.terms.commissionTaxBps / 100}% tax on the commission` : ""}.`
              : "CPSE takes no commission."}
          </p>

          <section className="card" style={{ padding: "var(--space-4)" }}>
            <h2 className="admin-section-title">Where you are paid</h2>
            {s.account ? (
              <AccountLine account={s.account} badge="In use" tone="badge-success" />
            ) : (
              !s.pendingAccount && (
                <p>Add a bank account or UPI ID. Until then nothing can be sent.</p>
              )
            )}
            {s.pendingAccount && (
              <AccountLine
                account={s.pendingAccount}
                badge="CPSE is checking it"
                tone="badge-warning"
              />
            )}
            {s.rejectedAccount && (
              <p role="status">
                {s.rejectedAccount.masked} was not approved: {s.rejectedAccount.rejectReason}
              </p>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setEditing(true)}
            >
              {s.account || s.pendingAccount ? "Change account" : "Add account"}
            </button>
          </section>

          <div>
            <SubTabs
              value={tab}
              onChange={setTab}
              options={[
                { value: "payouts", label: "Payouts" },
                { value: "statement", label: "Statement" },
              ]}
            />
            {tab === "payouts" ? (
              <PayoutList storeId={activeStoreId} />
            ) : (
              <Statement storeId={activeStoreId} />
            )}
          </div>
        </div>
      )}
      {editing && <AccountModal storeId={activeStoreId} onClose={() => setEditing(false)} />}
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

function AccountLine({
  account,
  badge,
  tone,
}: {
  account: PayoutAccount;
  badge: string;
  tone: string;
}) {
  return (
    <p>
      <strong>{account.masked}</strong> · {account.holderName}
      {account.ifsc ? ` · ${account.ifsc}` : ""} <span className={`badge ${tone}`}>{badge}</span>
    </p>
  );
}

function PayoutList({ storeId }: { storeId: string }) {
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ["payouts", storeId, "list", page],
    queryFn: () => payoutApi.list(storeId, page),
  });
  if (query.isLoading) return <Spinner />;
  if (query.error || !query.data)
    return <ErrorState error={query.error} onRetry={() => query.refetch()} />;
  const { payouts } = query.data.data;
  if (payouts.length === 0)
    return (
      <EmptyState
        icon={<IconRefresh size={32} />}
        title="No payouts yet"
        description="Each transfer to your account is listed here."
      />
    );
  return (
    <>
      <div className="table-container table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Amount</th>
              <th>To</th>
              <th>Status</th>
              <th>Bank reference</th>
            </tr>
          </thead>
          <tbody>
            {payouts.map((p) => (
              <tr key={p.id}>
                <td className="muted">{formatDateTime(p.paidAt ?? p.createdAt)}</td>
                <td>
                  <strong>{formatPaise(p.amountPaise)}</strong>
                </td>
                <td>{p.account?.masked ?? "—"}</td>
                <td>
                  <span className={`badge ${PAYOUT_BADGE[p.status]}`}>{p.statusLabel}</span>
                  {p.failureReason && <div className="tiny">{p.failureReason}</div>}
                </td>
                <td className="muted">{p.bankReference ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination meta={query.data.meta} onPage={setPage} />
    </>
  );
}

function Statement({ storeId }: { storeId: string }) {
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ["payouts", storeId, "statement", page],
    queryFn: () => payoutApi.statement(storeId, page),
  });
  if (query.isLoading) return <Spinner />;
  if (query.error || !query.data)
    return <ErrorState error={query.error} onRetry={() => query.refetch()} />;
  const { lines } = query.data.data;
  if (lines.length === 0)
    return (
      <EmptyState
        icon={<IconRefresh size={32} />}
        title="Nothing here yet"
        description="Completed orders that were paid online appear here."
      />
    );
  return (
    <>
      <div className="table-container table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>Date</th>
              <th>What</th>
              <th>Amount</th>
              <th>Balance</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id}>
                <td className="muted">{formatDateTime(l.at)}</td>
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
      <Pagination meta={query.data.meta} onPage={setPage} />
    </>
  );
}

function AccountModal({ storeId, onClose }: { storeId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [kind, setKind] = useState<"bank" | "upi">("bank");
  const [holderName, setHolderName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [again, setAgain] = useState("");
  const [ifsc, setIfsc] = useState("");
  const [vpa, setVpa] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: PayoutAccountInput) => payoutApi.saveAccount(storeId, body),
    onSuccess: (data) => {
      queryClient.setQueryData(["payouts", storeId, "summary"], data);
      showToast("Account sent to CPSE to check.", "success");
      onClose();
    },
    onError: (e) => setProblem(errorMessage(e)),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (save.isPending) return;
    const wrong =
      holderName.trim().length < 3
        ? "Write the account holder’s name, as the bank has it."
        : kind === "upi"
          ? /^[\w.-]+@\w+$/.test(vpa.trim())
            ? null
            : "A UPI ID looks like name@bank."
          : !/^\d{8,18}$/.test(accountNumber.trim())
            ? "An account number is 8 to 18 digits."
            : accountNumber.trim() !== again.trim()
              ? "The two account numbers are not the same."
              : /^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(ifsc.trim())
                ? null
                : "An IFSC looks like HDFC0000053.";
    setProblem(wrong);
    if (wrong) return;
    save.mutate(
      kind === "bank"
        ? {
            kind,
            holderName: holderName.trim(),
            accountNumber: accountNumber.trim(),
            ifsc: ifsc.trim().toUpperCase(),
          }
        : { kind, holderName: holderName.trim(), vpa: vpa.trim() },
    );
  };
  const field = (
    id: string,
    label: string,
    value: string,
    set: (v: string) => void,
    extra: React.InputHTMLAttributes<HTMLInputElement> = {},
  ) => (
    <div className="input-wrapper">
      <label className="input-label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className="input-field"
        value={value}
        autoComplete="off"
        onChange={(e) => set(e.target.value)}
        {...extra}
      />
    </div>
  );
  return (
    <Modal
      title="Where should CPSE pay you?"
      onClose={onClose}
      busy={save.isPending}
      footer={
        <>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            disabled={save.isPending}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="payout-account"
            className="btn btn-primary"
            disabled={save.isPending}
          >
            {save.isPending ? "Saving…" : "Save account"}
          </button>
        </>
      }
    >
      <form id="payout-account" className="stack" onSubmit={submit} noValidate>
        <SubTabs
          value={kind}
          onChange={(v) => {
            setKind(v);
            setProblem(null);
          }}
          options={[
            { value: "bank", label: "Bank account" },
            { value: "upi", label: "UPI ID" },
          ]}
        />
        {field("po-name", "Account holder’s name", holderName, setHolderName, { maxLength: 50 })}
        {kind === "bank" ? (
          <>
            {field("po-number", "Account number", accountNumber, setAccountNumber, {
              inputMode: "numeric",
              maxLength: 18,
            })}
            {field("po-again", "Account number again", again, setAgain, {
              inputMode: "numeric",
              maxLength: 18,
            })}
            {field("po-ifsc", "IFSC", ifsc, setIfsc, {
              maxLength: 11,
              autoCapitalize: "characters",
            })}
          </>
        ) : (
          field("po-vpa", "UPI ID", vpa, setVpa, { maxLength: 90, inputMode: "email" })
        )}
        {problem && (
          <p role="alert" className="input-error">
            {problem}
          </p>
        )}
        <p className="tiny">
          Use an account in the shop’s or owner’s name. CPSE checks it before the first payout. The
          full number goes to our payout partner; CPSE keeps only the last digits.
        </p>
      </form>
    </Modal>
  );
}
