import { useEffect, useRef, type ReactNode } from "react";
import { useRouter } from "@tanstack/react-router";
import { useAuth } from "./auth";
import { LoadingRegion, Skel } from "@/components/cpse/States";

/** Client-side gate for customer pages, mirroring the original RequireAuth. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const router = useRouter();
  const redirecting = useRef(false);

  // The address is read when we redirect, not subscribed to: it already says
  // /login while this page is still on screen, so following it would redirect
  // again and again (React error #185).
  useEffect(() => {
    if (status !== "signedOut") {
      redirecting.current = false;
      return;
    }
    if (redirecting.current) return;
    redirecting.current = true;
    const next = router.state.location.href;
    void router.navigate({ to: "/login", search: { next }, replace: true });
  }, [status, router]);

  if (status !== "signedIn") {
    return (
      <LoadingRegion label="Checking your account" className="mx-auto max-w-3xl space-y-4">
        <Skel className="h-10 w-1/2" />
        <Skel className="h-28 w-full rounded-2xl" />
        <Skel className="h-28 w-full rounded-2xl" />
      </LoadingRegion>
    );
  }
  return <>{children}</>;
}
