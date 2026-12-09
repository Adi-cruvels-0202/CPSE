import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@/merchant/router";
import { googleApi, googleQueryKey } from "../../api/endpoints";
import { errorMessage } from "../../api/client";
import type {
  GoogleConnection,
  GooglePath,
  GoogleStatus,
  GoogleUpdate,
  Store,
} from "../../api/types";
import { useToast } from "../../hooks/useToast";
import { Spinner } from "../../components/common/ui";
import { IconCheck, IconCopy, IconExternalLink } from "../../components/icons/Icons";

/**
 * Google Maps, Phase 1 (migration 0057): a guided flow. The merchant does each
 * step on Google; this page prefills what Google asks for, gives them their
 * permanent CPSE link to use as the website, and remembers how far they got.
 * CPSE never creates, claims or changes a listing.
 */

const STATUS_LABELS: Record<GoogleStatus, { label: string; tone: string }> = {
  not_started: { label: "Not started", tone: "badge-neutral" },
  in_progress: { label: "In progress", tone: "badge-info" },
  pending_verification: { label: "Waiting for Google", tone: "badge-warning" },
  verified: { label: "Live on Google Maps", tone: "badge-success" },
  disconnected: { label: "Disconnected", tone: "badge-neutral" },
};

const GAP_LABELS: Record<string, { text: string; tab: string }> = {
  address: { text: "the shop address", tab: "setup" },
  location: { text: "the map location", tab: "setup" },
  phone: { text: "a phone number", tab: "setup" },
  hours: { text: "opening hours", tab: "hours" },
};

const GOOGLE_CREATE_URL = "https://business.google.com/create";
const GOOGLE_MAPS_URL = "https://www.google.com/maps";

export default function GoogleMapsTab({ store }: { store: Store }) {
  const { data, isLoading, error } = useQuery({
    queryKey: googleQueryKey(store.id),
    queryFn: () => googleApi.get(store.id),
  });

  if (isLoading) return <Spinner large />;
  if (error || !data)
    return (
      <div className="alert-strip alert-strip-warning" role="alert">
        {errorMessage(error)}
      </div>
    );

  const google = data.google;
  if (!google.available) {
    return (
      <div className="setup-section">
        <div className="setup-section-header">
          <h2 className="setup-section-title">Connect your shop to Google Maps</h2>
          <p className="setup-section-desc">
            Make your shop easy to find on Google and send customers straight to your online store.
          </p>
        </div>
        <div className="setup-section-content">
          <div className="alert-strip alert-strip-info" role="status">
            This is not switched on for CPSE shops yet. Check back soon.
          </div>
        </div>
      </div>
    );
  }
  return <GoogleFlow store={store} google={google} />;
}

function GoogleFlow({ store, google }: { store: Store; google: GoogleConnection }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [isSaving, setIsSaving] = useState(false);
  const [mapsUrl, setMapsUrl] = useState(google.mapsUrl ?? "");

  const save = async (body: GoogleUpdate, success: string) => {
    setIsSaving(true);
    try {
      const result = await googleApi.update(store.id, body);
      queryClient.setQueryData(googleQueryKey(store.id), result);
      setMapsUrl(result.google.mapsUrl ?? "");
      showToast(success, "success");
    } catch (err) {
      showToast(errorMessage(err), "error");
    } finally {
      setIsSaving(false);
    }
  };

  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`${what} copied`, "success");
    } catch {
      showToast("Could not copy. Select the text and copy it instead.", "error");
    }
  };

  const status = STATUS_LABELS[google.status];
  const started = google.status !== "not_started" && google.status !== "disconnected";
  const address = [
    google.prefill.address.line1,
    google.prefill.address.line2,
    google.prefill.address.city,
    google.prefill.address.state,
    google.prefill.address.postalCode,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <div className="stack" style={{ display: "grid", gap: "var(--space-6)" }}>
      <div className="setup-section">
        <div className="setup-section-header">
          <h2 className="setup-section-title">
            Connect your shop to Google Maps{" "}
            <span
              className={`badge ${status.tone}`}
              style={{ marginLeft: "var(--space-2)", verticalAlign: "middle" }}
            >
              {status.label}
            </span>
          </h2>
          <p className="setup-section-desc">
            Make your shop easy to find on Google and send customers straight to your CPSE store.
            You do each step on Google; CPSE never creates or changes your Google listing, it only
            keeps track of where you are.
          </p>
        </div>
        <div className="setup-section-content">
          {!google.isPublished && (
            <div className="alert-strip alert-strip-warning" role="status">
              Your shop is not published yet. Publish it so the link works when customers tap it on
              Google.
            </div>
          )}
          {google.profileGaps.length > 0 && (
            <div className="alert-strip alert-strip-warning" role="status">
              Google will ask for{" "}
              {google.profileGaps.map((gap, index) => (
                <span key={gap}>
                  {index > 0 && (index === google.profileGaps.length - 1 ? " and " : ", ")}
                  <Link to={`/store/${GAP_LABELS[gap].tab}`}>{GAP_LABELS[gap].text}</Link>
                </span>
              ))}
              . Add {google.profileGaps.length > 1 ? "them" : "it"} to your shop first.
            </div>
          )}
          {google.storefrontLinkOutdated && (
            <div className="alert-strip alert-strip-danger" role="alert">
              Your shop link changed after you added it to Google. Update the website on Google to
              the link below, then confirm again.
            </div>
          )}

          <LinkRow
            label="Your CPSE shop link (use it as the website on Google)"
            value={google.storefrontUrl}
            onCopy={() => copy(google.storefrontUrl, "Shop link")}
          />
        </div>
      </div>

      {/* Step 1 — which path */}
      <div className="setup-section">
        <div className="setup-section-header">
          <h2 className="setup-section-title">1. Is your shop already on Google Maps?</h2>
          <p className="setup-section-desc">
            Search for your shop's name on Google Maps if you are not sure.
          </p>
        </div>
        <div className="setup-section-content">
          <div
            role="radiogroup"
            aria-label="Is your shop already on Google Maps?"
            style={{
              display: "grid",
              gap: "var(--space-3)",
              gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            }}
          >
            <PathChoice
              path="new_listing"
              selected={google.path === "new_listing" && started}
              title="No, it is not listed"
              description="Create a Business Profile on Google with your shop's details."
              disabled={isSaving}
              onChoose={() =>
                save(
                  { path: "new_listing", status: "in_progress" },
                  "Saved. Follow the steps below on Google.",
                )
              }
            />
            <PathChoice
              path="existing_listing"
              selected={google.path === "existing_listing" && started}
              title="Yes, it is listed"
              description="Claim the listing on Google, or ask whoever manages it to give you access."
              disabled={isSaving}
              onChoose={() =>
                save(
                  { path: "existing_listing", status: "in_progress" },
                  "Saved. Follow the steps below on Google.",
                )
              }
            />
          </div>
        </div>
      </div>

      {/* Step 2 — on Google */}
      {started && google.path === "new_listing" && (
        <div className="setup-section">
          <div className="setup-section-header">
            <h2 className="setup-section-title">2. Create your Business Profile on Google</h2>
            <p className="setup-section-desc">
              Sign in with the Google account you want to manage the shop with, and use these
              details.
            </p>
          </div>
          <div className="setup-section-content">
            <LinkRow
              label="Shop name"
              value={google.prefill.name}
              onCopy={() => copy(google.prefill.name, "Shop name")}
            />
            {address && (
              <LinkRow label="Address" value={address} onCopy={() => copy(address, "Address")} />
            )}
            {google.prefill.phone && (
              <LinkRow
                label="Phone"
                value={google.prefill.phone}
                onCopy={() => copy(google.prefill.phone!, "Phone")}
              />
            )}
            <LinkRow
              label="Website"
              value={google.prefill.website}
              onCopy={() => copy(google.prefill.website, "Website")}
            />
            <p className="input-helper">
              Google checks that the shop is real before it appears on Maps, usually by phone,
              email, video or a postcard. That can take a few days.
            </p>
            <div style={{ display: "flex", gap: "var(--space-3)", flexWrap: "wrap" }}>
              <a
                className="btn btn-secondary"
                href={GOOGLE_CREATE_URL}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open Google Business Profile <IconExternalLink size={13} />
              </a>
              {google.status === "in_progress" && (
                <button
                  className="btn btn-primary"
                  disabled={isSaving}
                  onClick={() =>
                    save(
                      { status: "pending_verification" },
                      "Saved. We will wait for Google with you.",
                    )
                  }
                >
                  I have sent it to Google
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {started && google.path === "existing_listing" && (
        <div className="setup-section">
          <div className="setup-section-header">
            <h2 className="setup-section-title">2. Claim your listing on Google</h2>
            <p className="setup-section-desc">
              Open your shop on Google Maps and choose <strong>Claim this business</strong> or{" "}
              <strong>Own this business?</strong>, then follow Google's steps. If someone else
              already manages it, Google asks them to give you access.
            </p>
          </div>
          <div className="setup-section-content">
            <div style={{ display: "flex", gap: "var(--space-3)", flexWrap: "wrap" }}>
              <a
                className="btn btn-secondary"
                href={GOOGLE_MAPS_URL}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open Google Maps <IconExternalLink size={13} />
              </a>
              {google.status === "in_progress" && (
                <button
                  className="btn btn-primary"
                  disabled={isSaving}
                  onClick={() =>
                    save(
                      { status: "pending_verification" },
                      "Saved. We will wait for Google with you.",
                    )
                  }
                >
                  I have asked Google for access
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Step 3 — website and Maps link */}
      {started && (
        <div className="setup-section">
          <div className="setup-section-header">
            <h2 className="setup-section-title">3. Point Google to your CPSE shop</h2>
            <p className="setup-section-desc">
              In your Business Profile, set the <strong>website</strong> to your CPSE shop link, so
              people who find you on Maps can order online.
            </p>
          </div>
          <div className="setup-section-content">
            <label
              className="switch"
              style={{ display: "flex", alignItems: "center", gap: "var(--space-3)" }}
            >
              <input
                type="checkbox"
                className="switch-input"
                checked={google.storefrontLinked && !google.storefrontLinkOutdated}
                disabled={isSaving}
                onChange={(e) =>
                  save(
                    { storefrontLinked: e.target.checked },
                    e.target.checked ? "Saved: your shop link is on Google." : "Saved.",
                  )
                }
              />
              <span className="switch-slider" />
              <span style={{ fontSize: "var(--text-md)", fontWeight: "var(--font-medium)" }}>
                I have added my CPSE shop link as the website on Google
              </span>
            </label>

            <div className="input-wrapper">
              <label className="input-label" htmlFor="google-maps-url">
                Your shop's Google Maps link
              </label>
              <input
                id="google-maps-url"
                type="url"
                inputMode="url"
                className="input-field mono"
                placeholder="https://maps.app.goo.gl/…"
                value={mapsUrl}
                onChange={(e) => setMapsUrl(e.target.value)}
              />
              <span className="input-helper">
                On Google Maps, open your shop, tap Share, then Copy link.
              </span>
            </div>
            <div
              style={{
                display: "flex",
                gap: "var(--space-3)",
                flexWrap: "wrap",
                justifyContent: "flex-end",
              }}
            >
              <button
                className="btn btn-secondary"
                disabled={isSaving || mapsUrl.trim() === (google.mapsUrl ?? "")}
                onClick={() => save({ mapsUrl: mapsUrl.trim() || null }, "Google Maps link saved.")}
              >
                Save link
              </button>
              {google.status !== "verified" && (
                <button
                  className="btn btn-primary"
                  disabled={isSaving || !mapsUrl.trim()}
                  onClick={() =>
                    save(
                      { status: "verified", mapsUrl: mapsUrl.trim() },
                      "Your shop is live on Google Maps.",
                    )
                  }
                >
                  <IconCheck size={14} /> My shop is live on Google Maps
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {google.status === "verified" && google.mapsUrl && (
        <div className="alert-strip alert-strip-info" role="status">
          Customers can find you on Google Maps.{" "}
          <a href={google.mapsUrl} target="_blank" rel="noopener noreferrer">
            See your listing <IconExternalLink size={12} />
          </a>
        </div>
      )}

      {google.status !== "not_started" && (
        <div style={{ display: "flex", gap: "var(--space-3)", flexWrap: "wrap" }}>
          {google.status !== "disconnected" && (
            <button
              className="btn btn-ghost btn-sm"
              disabled={isSaving}
              onClick={() =>
                save(
                  { status: "disconnected" },
                  "Disconnected. Your Google listing itself is unchanged.",
                )
              }
            >
              Disconnect from CPSE
            </button>
          )}
          <button
            className="btn btn-ghost btn-sm"
            disabled={isSaving}
            onClick={() =>
              save({ status: "not_started" }, "Cleared. You can start again any time.")
            }
          >
            Start over
          </button>
        </div>
      )}
    </div>
  );
}

function PathChoice({
  path,
  selected,
  title,
  description,
  disabled,
  onChoose,
}: {
  path: GooglePath;
  selected: boolean;
  title: string;
  description: string;
  disabled: boolean;
  onChoose: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      data-path={path}
      className="card card-sm"
      disabled={disabled}
      onClick={selected ? undefined : onChoose}
      style={{
        textAlign: "left",
        cursor: selected ? "default" : "pointer",
        borderColor: selected ? "var(--color-primary)" : undefined,
        boxShadow: selected ? "0 0 0 1px var(--color-primary)" : undefined,
      }}
    >
      <strong style={{ display: "flex", alignItems: "center", gap: "var(--space-2)" }}>
        {selected && <IconCheck size={14} />} {title}
      </strong>
      <span className="input-helper" style={{ display: "block", marginTop: "var(--space-1)" }}>
        {description}
      </span>
    </button>
  );
}

function LinkRow({ label, value, onCopy }: { label: string; value: string; onCopy: () => void }) {
  return (
    <div className="input-wrapper">
      <span className="input-label">{label}</span>
      <div style={{ display: "flex", gap: "var(--space-2)", alignItems: "center" }}>
        <code
          className="input-field mono"
          style={{ flex: 1, overflowWrap: "anywhere", userSelect: "all" }}
        >
          {value}
        </code>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={onCopy}
          aria-label={`Copy ${label.toLowerCase()}`}
        >
          <IconCopy size={14} /> Copy
        </button>
      </div>
    </div>
  );
}
