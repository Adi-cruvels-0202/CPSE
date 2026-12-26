import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthProvider } from "@/customer/auth";
import { RequireAuth } from "@/customer/RequireAuth";
import { safeNext } from "@/customer/safeNext";
import { clearSession } from "@/lib/cpse/tokens";

/** A gated page and a sign-in page that is slow to open, as a code-split route is. */
function openSignedOut(path: string, { strict = false } = {}) {
  let openLogin = () => {};
  const loginReady = new Promise<void>((resolve) => {
    openLogin = resolve;
  });
  const root = createRootRoute({
    component: () => (
      <AuthProvider>
        <Outlet />
      </AuthProvider>
    ),
  });
  const orders = createRoute({
    getParentRoute: () => root,
    path: "/orders",
    component: () => (
      <RequireAuth>
        <p>Your orders</p>
      </RequireAuth>
    ),
  });
  const login = createRoute({
    getParentRoute: () => root,
    path: "/login",
    loader: () => loginReady,
    component: () => <p>Sign in page</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([orders, login]),
    basepath: "/v2",
    history: createMemoryHistory({ initialEntries: [`/v2${path}`] }),
  });
  const navigate = vi.spyOn(router, "navigate");
  const app = (
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>
  );
  render(strict ? <StrictMode>{app}</StrictMode> : app);
  return { router, navigate, openLogin };
}

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

describe("RequireAuth while signed out", () => {
  beforeEach(() => clearSession());
  afterEach(cleanup);

  it.each([
    ["normally", false],
    ["in StrictMode", true],
  ])("goes to sign-in once, even while that page is still loading (%s)", async (_, strict) => {
    const { router, navigate, openLogin } = openSignedOut("/orders?status=placed", { strict });
    await settle();

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Your orders")).toBeNull();

    openLogin();
    expect(await screen.findByText("Sign in page")).toBeInTheDocument();
    const { next } = router.state.location.search as { next: string };
    expect(router.state.location.pathname).toBe("/login");
    expect(safeNext(next)).toBe("/orders?status=placed");
  });
});
