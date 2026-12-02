import { createFileRoute } from "@tanstack/react-router";
import merchantCss from "@/merchant/merchant.css?url";
import riderCss from "@/rider/rider.css?url";
import { ToastProvider } from "@/merchant/hooks/useToast";
import RiderApp from "@/rider/RiderApp";

/**
 * The CPSE rider app in the V2 shell (decision D3). Same screens as the
 * original /rider, with its own session (cpse.rider.session).
 */
export const Route = createFileRoute("/rider")({
  head: () => ({
    meta: [
      { title: "CPSE rider" },
      { name: "description", content: "Deliver orders from local shops with CPSE." },
      { name: "robots", content: "noindex" },
      { name: "theme-color", content: "#0f766e" },
    ],
    links: [
      { rel: "stylesheet", href: merchantCss },
      { rel: "stylesheet", href: riderCss },
    ],
  }),
  component: () => (
    <div className="merchant-app min-h-screen">
      <ToastProvider>
        <RiderApp />
      </ToastProvider>
    </div>
  ),
});
