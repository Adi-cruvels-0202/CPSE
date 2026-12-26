import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { errorMessage } from "@/merchant/api/client";
import { useToast } from "@/merchant/hooks/useToast";
import {
  EmptyState,
  ErrorState,
  Modal,
  PageHeader,
  Pagination,
  Spinner,
  formatDateTime,
} from "@/merchant/components/common/ui";
import { IconCheck } from "@/merchant/components/icons/Icons";
import { adminApi, type SystemAlert } from "./adminApi";
import { useAlertSummary } from "./useAlertSummary";
import { NavLink } from "./router";

/**
 * Admin → Alerts (migration 0065): background jobs and partners that keep
 * failing. An alert closes by itself when the thing works again.
 */

type Can = (permission: string) => boolean;

/** On every admin page until someone acknowledges the alert. */
export function AlertBanner({ enabled }: { enabled: boolean }) {
  const { data } = useAlertSummary(enabled);
  if (!data?.unseen || !data.latest) return null;
  return (
    <div
      role="alert"
      className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-destructive/40 bg-destructive-soft px-4 py-3 text-sm text-destructive"
    >
      <TriangleAlert size={18} aria-hidden="true" />
      <span className="min-w-0 flex-1 font-semibold">
        {data.latest.title}
        {data.unseen > 1 ? ` (and ${data.unseen - 1} more)` : ""}
      </span>
      <NavLink to="/admin/alerts" className="font-bold underline underline-offset-4">
        See alerts
      </NavLink>
    </div>
  );
}

const KIND_LABEL: Record<SystemAlert["kind"], string> = {
  job: "Background job",
  delivery_partner: "Delivery partner",
  voucher_provider: "Voucher provider",
};

export function AlertsPage({ can }: { can: Can }) {
  const [state, setState] = useState<"open" | "resolved">("open");
  const [page, setPage] = useState(1);
  const [closing, setClosing] = useState<SystemAlert | null>(null);
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: ["admin-alerts", "list", state, page],
    queryFn: () => adminApi.alerts({ state, page }),
    refetchInterval: 60_000,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["admin-alerts"] });
  const acknowledge = useMutation({
    mutationFn: (id: string) => adminApi.acknowledgeAlert(id),
    onSuccess: refresh,
    onError: (err) => showToast(errorMessage(err), "error"),
  });
  const alerts = list.data?.data.alerts ?? [];
  const manage = can("alerts.manage");

  return (
    <div className="stack">
      <PageHeader
        title="Alerts"
        subtitle="Background jobs and partners that failed three times in a row. An alert closes by itself once the problem is gone."
      />
      <div className="filters-bar" role="group" aria-label="Which alerts">
        {(["open", "resolved"] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={state === value}
            className={`btn ${state === value ? "btn-primary" : "btn-secondary"}`}
            onClick={() => {
              setState(value);
              setPage(1);
            }}
          >
            {value === "open" ? "Open" : "Past"}
          </button>
        ))}
      </div>
      {list.isLoading ? (
        <Spinner />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : list.data?.data.ready === false ? (
        <EmptyState
          icon={<TriangleAlert size={32} />}
          title="Monitoring is not on yet"
          description="Database migration 0065 has not been applied, so nothing is being recorded."
        />
      ) : alerts.length === 0 ? (
        <EmptyState
          icon={<IconCheck size={32} />}
          title={state === "open" ? "Nothing keeps failing" : "No past alerts"}
          description={
            state === "open" ? "You will see a banner here if something does." : undefined
          }
        />
      ) : (
        <ul className="stack">
          {alerts.map((alert) => (
            <li key={alert.id} className="card">
              <div
                className="filters-bar"
                style={{ alignItems: "flex-start", justifyContent: "space-between" }}
              >
                <div className="min-w-0">
                  <strong>{alert.title}</strong>
                  <div className="tiny">
                    {KIND_LABEL[alert.kind]} · {alert.failures} failures in a row · since{" "}
                    {formatDateTime(alert.firstFailedAt)} · last{" "}
                    {formatDateTime(alert.lastFailedAt)}
                  </div>
                </div>
                <span
                  className={`badge ${alert.resolvedAt ? "badge-success" : alert.acknowledgedAt ? "badge-warning" : "badge-danger"}`}
                >
                  {alert.resolution === "recovered"
                    ? "Working again"
                    : alert.resolution === "closed"
                      ? "Closed"
                      : alert.acknowledgedAt
                        ? "Being looked at"
                        : "New"}
                </span>
              </div>
              {alert.lastError && (
                <p className="mt-2 break-words rounded-lg bg-sunk px-3 py-2 text-sm">
                  {alert.lastError}
                </p>
              )}
              {alert.resolvedAt ? (
                <p className="tiny mt-2">Ended {formatDateTime(alert.resolvedAt)}</p>
              ) : (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {alert.acknowledgedAt ? (
                    <span className="tiny">
                      {alert.acknowledgedBy ?? "An admin"} is on it since{" "}
                      {formatDateTime(alert.acknowledgedAt)}
                    </span>
                  ) : manage ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={acknowledge.isPending}
                      onClick={() => acknowledge.mutate(alert.id)}
                    >
                      I’m on it
                    </button>
                  ) : null}
                  {manage && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setClosing(alert)}
                    >
                      Close
                    </button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <Pagination meta={list.data?.meta} onPage={setPage} />
      {closing && <CloseAlert alert={closing} onDone={refresh} onClose={() => setClosing(null)} />}
    </div>
  );
}

function CloseAlert({
  alert,
  onDone,
  onClose,
}: {
  alert: SystemAlert;
  onDone: () => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const close = useMutation({
    mutationFn: () => adminApi.closeAlert(alert.id, reason.trim()),
    onSuccess: () => {
      onDone();
      onClose();
    },
  });
  return (
    <Modal
      title="Close this alert?"
      onClose={onClose}
      busy={close.isPending}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Keep it open
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={reason.trim().length < 3 || close.isPending}
            onClick={() => close.mutate()}
          >
            {close.isPending ? "Closing…" : "Close alert"}
          </button>
        </>
      }
    >
      <p className="mb-3">
        {alert.title}. You don’t need to close alerts that will recover: they close by themselves.
        It opens again after three more failures.
      </p>
      <label className="input-label" htmlFor="close-reason">
        Why
      </label>
      <input
        id="close-reason"
        className="input-field"
        value={reason}
        maxLength={300}
        onChange={(e) => setReason(e.target.value)}
        placeholder="e.g. We switched this partner off"
      />
      {close.error ? (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {errorMessage(close.error)}
        </p>
      ) : null}
    </Modal>
  );
}
