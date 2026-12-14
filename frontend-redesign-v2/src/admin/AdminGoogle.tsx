import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "@/merchant/api/client";
import { useToast } from "@/merchant/hooks/useToast";
import {
  EmptyState,
  ErrorState,
  PageHeader,
  Pagination,
  Spinner,
  formatDateTime,
} from "@/merchant/components/common/ui";
import { IconStore } from "@/merchant/components/icons/Icons";
import { adminApi } from "./adminApi";

/**
 * Admin → Google Maps (migration 0057). Shops put themselves on Google Maps
 * through a guided flow; CPSE makes no Google calls. Operations switch the
 * flow on for merchants and see who is stuck. `can` comes from the console.
 */

type Can = (permission: string) => boolean;

const STATUS_LABEL: Record<string, string> = {
  in_progress: "In progress",
  pending_verification: "Waiting for Google",
  verified: "Live on Google Maps",
  disconnected: "Disconnected",
};
const STATUS_TONE: Record<string, string> = {
  in_progress: "badge-info",
  pending_verification: "badge-warning",
  verified: "badge-success",
  disconnected: "badge-danger",
};
const PATH_LABEL: Record<string, string> = {
  new_listing: "New listing",
  existing_listing: "Claiming a listing",
};
const Tile = ({ label, value }: { label: string; value: number }) => (
  <div className="metric-tile">
    <div className="metric__label">{label}</div>
    <div className="metric__value">{value}</div>
  </div>
);

export function GooglePage({ can }: { can: Can }) {
  return (
    <div className="stack">
      <PageHeader
        title="Google Maps"
        subtitle="Shops add themselves to Google Maps with a guided checklist. CPSE does not talk to Google; what you see is what merchants told us."
      />
      <GoogleSwitch can={can} />
      <Connections />
    </div>
  );
}

function GoogleSwitch({ can }: { can: Can }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: ["admin-google-settings"],
    queryFn: () => adminApi.googleSettings(),
  });
  const save = useMutation({
    mutationFn: (isEnabled: boolean) => adminApi.saveGoogleSettings(isEnabled),
    onSuccess: (data) => {
      queryClient.setQueryData(["admin-google-settings"], data);
      showToast(
        data.settings.isEnabled
          ? "Merchants can now set up Google Maps."
          : "Google Maps setup is hidden from merchants.",
        "success",
      );
    },
    onError: (err) => showToast(errorMessage(err), "error"),
  });
  if (settings.isLoading) return <Spinner />;
  if (settings.error || !settings.data)
    return <ErrorState error={settings.error} onRetry={() => settings.refetch()} />;
  const on = settings.data.settings.isEnabled;
  return (
    <div className="card">
      <div
        className="filters-bar"
        style={{ alignItems: "center", justifyContent: "space-between" }}
      >
        <div>
          <strong>Google Maps setup for merchants is {on ? "on" : "off"}</strong>
          <div className="tiny">
            {on
              ? "Merchants see the Google Maps tab and a prompt in their store settings."
              : "Merchants see that it is coming soon. Progress already made is kept."}
          </div>
        </div>
        {can("google.manage") ? (
          <button
            type="button"
            className={`btn ${on ? "btn-secondary" : "btn-primary"}`}
            disabled={save.isPending}
            onClick={() => save.mutate(!on)}
          >
            {save.isPending ? "Saving…" : on ? "Turn off" : "Turn on"}
          </button>
        ) : (
          <span className="tiny">Only operations can change this.</span>
        )}
      </div>
    </div>
  );
}

function Connections() {
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ["admin-google-connections", status, page],
    queryFn: () => adminApi.googleConnections({ status: status || undefined, page }),
  });
  const counts = list.data?.data.counts;
  const rows = list.data?.data.connections ?? [];
  return (
    <div className="stack">
      {counts && (
        <div className="metric-grid">
          <Tile label="In progress" value={counts.in_progress} />
          <Tile label="Waiting for Google" value={counts.pending_verification} />
          <Tile label="Live on Google Maps" value={counts.verified} />
          <Tile label="Stuck 14+ days" value={counts.stalled} />
          <Tile label="Disconnected" value={counts.disconnected} />
        </div>
      )}
      <div className="filters-bar">
        <div className="input-wrapper">
          <label className="input-label" htmlFor="gg-status">
            Status
          </label>
          <select
            id="gg-status"
            className="input-field"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All started</option>
            <option value="stalled">Stuck 14+ days</option>
            <option value="in_progress">In progress</option>
            <option value="pending_verification">Waiting for Google</option>
            <option value="verified">Live on Google Maps</option>
            <option value="disconnected">Disconnected</option>
          </select>
        </div>
      </div>
      {list.isLoading ? (
        <Spinner />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<IconStore size={32} />}
          title="No shops here"
          description="Shops appear once they start the Google Maps checklist."
        />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Shop</th>
                <th>Status</th>
                <th>Route</th>
                <th>Since</th>
                <th>Links</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.store.id}>
                  <td>
                    <strong>{c.store.name ?? "Deleted shop"}</strong>
                    <div className="tiny">
                      {[c.store.city, c.store.isPublished ? null : "not published"]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  </td>
                  <td>
                    <span className={`badge ${STATUS_TONE[c.status] ?? ""}`}>
                      {STATUS_LABEL[c.status] ?? c.status}
                    </span>
                    {c.stalled && <div className="tiny">Stuck — follow up</div>}
                  </td>
                  <td>{c.path ? PATH_LABEL[c.path] : "—"}</td>
                  <td>{c.statusChangedAt ? formatDateTime(c.statusChangedAt) : "—"}</td>
                  <td className="tiny">
                    {c.mapsUrl ? (
                      <a href={c.mapsUrl} target="_blank" rel="noopener noreferrer">
                        Google Maps
                      </a>
                    ) : (
                      "No Maps link"
                    )}
                    <div>
                      {c.storefrontLinked
                        ? c.storefrontLinkOutdated
                          ? "CPSE link outdated"
                          : "CPSE link added"
                        : "CPSE link not added"}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Pagination meta={list.data?.meta} onPage={setPage} />
    </div>
  );
}
