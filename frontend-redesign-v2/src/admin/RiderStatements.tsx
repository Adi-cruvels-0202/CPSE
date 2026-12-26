import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "@/merchant/api/client";
import { useToast } from "@/merchant/hooks/useToast";
import { formatPaise } from "@/merchant/lib/money";
import {
  EmptyState,
  ErrorState,
  Modal,
  Pagination,
  Spinner,
  formatDateTime,
} from "@/merchant/components/common/ui";
import { IconUser } from "@/merchant/components/icons/Icons";
import { adminApi } from "./adminApi";

/**
 * Admin → Riders → Weekly pay (migration 0068). What each rider earned from
 * Monday to Sunday, what is still owed up to that Sunday, and recording the
 * transfer. CPSE does not send the money: it is paid outside and noted here.
 */

const KIND_LABELS: Record<string, string> = {
  delivery: "Delivery",
  cancellation: "Cancelled trip",
  peak_bonus: "Peak bonus",
  target_bonus: "Daily target bonus",
  adjustment: "Correction",
};

const shift = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const day = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

export function RiderStatements() {
  const [week, setWeek] = useState<string | undefined>();
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ["admin-rider-statements", week ?? "last", page],
    queryFn: () => adminApi.riderStatements({ week, page }),
  });
  if (list.isLoading) return <Spinner large />;
  if (list.error || !list.data)
    return <ErrorState error={list.error} onRetry={() => list.refetch()} />;
  const { week: shown, statements, totals, ready } = list.data.data;
  const go = (days: number) => {
    setWeek(shift(shown.start, days));
    setPage(1);
  };
  if (!ready) {
    return (
      <EmptyState
        icon={<IconUser size={32} />}
        title="Weekly pay is not on yet"
        description="It needs database update 0068. Until then, record payouts from each rider."
      />
    );
  }
  return (
    <div className="stack">
      <div className="filters-bar" style={{ alignItems: "center" }}>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => go(-7)}>
          Earlier week
        </button>
        <strong aria-live="polite">
          {day(shown.start)} to {day(shown.endsOn)}
        </strong>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!shown.isOver}
          onClick={() => go(7)}
        >
          Later week
        </button>
      </div>
      {!shown.isOver && (
        <p className="tiny">This week is still running. It can be paid once it ends on Sunday.</p>
      )}
      {statements.length === 0 ? (
        <EmptyState
          icon={<IconUser size={32} />}
          title="No rider pay this week"
          description="Riders appear here once they earn something, or are owed from before."
        />
      ) : (
        <>
          <p>
            Earned {formatPaise(totals.totalPaise)} · Still to pay{" "}
            <strong>{formatPaise(totals.duePaise)}</strong>
          </p>
          <div className="table-container table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Rider</th>
                  <th>Trips</th>
                  <th>Trip pay</th>
                  <th>Bonuses</th>
                  <th>Other</th>
                  <th>Week total</th>
                  <th>From before</th>
                  <th>To pay</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {statements.map((s) => (
                  <tr key={s.rider.id}>
                    <td>
                      {s.rider.name}
                      <div className="tiny">{s.rider.phone}</div>
                    </td>
                    <td>{s.trips}</td>
                    <td>{formatPaise(s.tripsPaise)}</td>
                    <td>{formatPaise(s.bonusPaise)}</td>
                    <td>{formatPaise(s.otherPaise)}</td>
                    <td>{formatPaise(s.totalPaise)}</td>
                    <td>{formatPaise(s.carriedPaise)}</td>
                    <td>
                      {s.duePaise === 0 ? (
                        <span className="badge badge-success">Nothing due</span>
                      ) : (
                        <strong>{formatPaise(s.duePaise)}</strong>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        aria-label={`Open ${s.rider.name}’s statement`}
                        onClick={() => setOpen(s.rider.id)}
                      >
                        Open
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <Pagination meta={list.data.meta} onPage={setPage} />
      {open && <StatementModal riderId={open} week={shown.start} onClose={() => setOpen(null)} />}
    </div>
  );
}

function StatementModal({
  riderId,
  week,
  onClose,
}: {
  riderId: string;
  week: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [reference, setReference] = useState("");
  const key = ["admin-rider-statement", riderId, week];
  const query = useQuery({
    queryKey: key,
    queryFn: () => adminApi.riderStatement(riderId, week),
  });
  const due = query.data?.statement.duePaise ?? 0;
  const paid = useMutation({
    mutationFn: () =>
      adminApi.payRiderStatement(riderId, {
        week,
        amountPaise: due,
        reference: reference.trim(),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(key, data);
      setReference("");
      for (const k of ["admin-rider-statements", "admin-rider", "admin-log"])
        queryClient.invalidateQueries({ queryKey: [k] });
      showToast("Payout recorded.", "success");
    },
    onError: (e) => {
      showToast(errorMessage(e), "error");
      // What is owed may have changed: show the figure as it is now, and make
      // the admin type the reference again rather than record another amount with one click.
      setReference("");
      query.refetch();
    },
  });
  const d = query.data;
  return (
    <Modal
      title={
        d ? `${d.statement.rider.name}: ${day(d.week.start)} to ${day(d.week.endsOn)}` : "Statement"
      }
      size="lg"
      onClose={onClose}
      busy={paid.isPending}
    >
      {query.isLoading ? (
        <Spinner />
      ) : !d ? (
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : (
        <div className="stack">
          <div className="detail-row">
            <span className="detail-label">Earned this week</span>
            <span>{formatPaise(d.statement.totalPaise)}</span>
          </div>
          <div className="detail-row">
            <span className="detail-label">Unpaid from before</span>
            <span>{formatPaise(d.statement.carriedPaise)}</span>
          </div>
          <div className="detail-row">
            <span className="detail-label">To pay now</span>
            <strong>{formatPaise(due)}</strong>
          </div>
          {d.laterCorrectionsPaise !== 0 && (
            <p role="status">
              Corrections of {formatPaise(d.laterCorrectionsPaise)} were made after this week. They
              are not in this amount; they count in a later statement.
            </p>
          )}
          {due > 0 && d.week.isOver && (
            <form
              className="filters-bar"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                if (reference.trim().length >= 3 && !paid.isPending) paid.mutate();
              }}
            >
              <div className="input-wrapper" style={{ flex: 1 }}>
                <label className="input-label" htmlFor="rs-ref">
                  Payment reference (UPI or bank) for {formatPaise(due)}
                </label>
                <input
                  id="rs-ref"
                  className="input-field"
                  value={reference}
                  maxLength={120}
                  onChange={(e) => setReference(e.target.value)}
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={reference.trim().length < 3 || paid.isPending}
              >
                Mark {formatPaise(due)} paid
              </button>
            </form>
          )}
          {due > 0 && d.week.isOver && (
            <p className="tiny">
              Send the money first. CPSE does not transfer it; this only records that you did.
            </p>
          )}
          {due < 0 && (
            <p className="tiny">
              Corrections come to more than the pay, so there is nothing to transfer. It is taken
              off the next statement.
            </p>
          )}
          {d.payouts.length > 0 && (
            <ul className="tiny" style={{ margin: 0 }}>
              {d.payouts.map((p) => (
                <li key={p.id}>
                  {formatDateTime(p.at)} · {formatPaise(p.amountPaise)} paid · ref {p.reference}
                </li>
              ))}
            </ul>
          )}
          <h3 className="admin-section-title">Lines</h3>
          {d.lines.length === 0 ? (
            <p className="tiny">Nothing earned this week.</p>
          ) : (
            <div className="table-container table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>What</th>
                    <th>Amount</th>
                    <th>Paid</th>
                  </tr>
                </thead>
                <tbody>
                  {d.lines.map((l) => (
                    <tr key={l.id}>
                      <td>{formatDateTime(l.at)}</td>
                      <td>
                        {KIND_LABELS[l.kind] ?? "Earning"}
                        {l.distanceKm !== null ? ` · ${l.distanceKm} km` : ""}
                        {l.note ? <div className="tiny">{l.note}</div> : null}
                      </td>
                      <td>{formatPaise(l.amountPaise)}</td>
                      <td>{l.paid ? "Yes" : "Not yet"}</td>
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
