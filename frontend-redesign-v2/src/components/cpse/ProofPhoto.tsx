import { useState } from "react";

/**
 * The rider's photo of the parcel at the door (migration 0058). The image sits
 * in private storage; `load` asks the API for a link that works for a few
 * minutes, and the photo is shown in place once it arrives.
 */
export function ProofPhoto({
  takenAt,
  load,
  className,
}: {
  takenAt: string;
  load: () => Promise<{ url: string }>;
  className?: string;
}) {
  const [state, setState] = useState<{
    status: "idle" | "loading" | "shown" | "error";
    url?: string;
    message?: string;
  }>({ status: "idle" });
  const when = new Date(takenAt).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
  const show = async () => {
    setState({ status: "loading" });
    try {
      const { url } = await load();
      setState({ status: "shown", url });
    } catch (error) {
      setState({
        status: "error",
        message: error instanceof Error ? error.message : "Could not open the photo.",
      });
    }
  };
  return (
    <div className={className}>
      <p style={{ margin: 0 }}>
        Photo at the door, {when}.{" "}
        {state.status !== "shown" && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={show}
            disabled={state.status === "loading"}
          >
            {state.status === "loading" ? "Opening…" : "View photo"}
          </button>
        )}
      </p>
      {state.status === "error" && (
        <p role="alert" style={{ margin: 0 }}>
          {state.message}
        </p>
      )}
      {state.status === "shown" && state.url && (
        <img
          src={state.url}
          alt="The parcel at the door, photographed by the rider"
          loading="lazy"
          style={{
            display: "block",
            maxWidth: "100%",
            maxHeight: "22rem",
            marginTop: "0.5rem",
            borderRadius: "0.75rem",
            objectFit: "contain",
          }}
        />
      )}
    </div>
  );
}
