import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AlertBanner, AlertsPage } from "@/admin/AdminAlerts";
import { adminApi, type SystemAlert } from "@/admin/adminApi";

vi.mock("@/admin/router", () => ({
  NavLink: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@/merchant/hooks/useToast", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

const alert: SystemAlert = {
  id: "a1",
  kind: "delivery_partner",
  subject: "rapido",
  operation: "quote",
  title: "Rapido: price quotes keep failing",
  failures: 4,
  lastError: "The partner answered 503.",
  firstFailedAt: "2026-12-26T09:00:00Z",
  lastFailedAt: "2026-12-26T09:10:00Z",
  openedAt: "2026-12-26T09:05:00Z",
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  resolution: null,
};
const show = (ui: ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

describe("Admin alerts", () => {
  beforeEach(() => {
    vi.spyOn(adminApi, "alerts").mockResolvedValue({ data: { alerts: [alert], ready: true } });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("the banner names the newest unseen alert, and is gone when all are seen", async () => {
    const summary = vi.spyOn(adminApi, "alertSummary");
    summary.mockResolvedValue({
      open: 3,
      unseen: 2,
      latest: { id: "a1", title: alert.title },
      ready: true,
    });
    show(<AlertBanner enabled />);
    expect(await screen.findByRole("alert")).toHaveTextContent(`${alert.title} (and 1 more)`);
    cleanup();

    summary.mockResolvedValue({ open: 1, unseen: 0, latest: null, ready: true });
    show(<AlertBanner enabled />);
    await waitFor(() => expect(summary).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("acknowledges, and closes only with a reason", async () => {
    const acknowledge = vi.spyOn(adminApi, "acknowledgeAlert").mockResolvedValue({ alert });
    const close = vi.spyOn(adminApi, "closeAlert").mockResolvedValue({ alert });
    show(<AlertsPage can={() => true} />);
    expect(await screen.findByText("The partner answered 503.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "I’m on it" }));
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith("a1"));

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const confirm = await screen.findByRole("button", { name: "Close alert" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Why"), { target: { value: "Partner is off" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(close).toHaveBeenCalledWith("a1", "Partner is off"));
  });

  it("a role that may only look gets no buttons", async () => {
    show(<AlertsPage can={(p) => p === "alerts.view"} />);
    await screen.findByText(alert.title);
    expect(screen.queryByRole("button", { name: "I’m on it" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });
});
