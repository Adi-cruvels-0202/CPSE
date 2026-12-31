import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PayoutsAdminPage } from "@/admin/AdminPayouts";
import { adminApi } from "@/admin/adminApi";
import { payoutApi } from "@/merchant/api/ops";
import PayoutsPage from "@/merchant/features/tools/PayoutsPage";

vi.mock("@/merchant/hooks/useToast", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/merchant/hooks/useStore", () => ({ useActiveStore: () => ({ activeStoreId: "s1" }) }));

const show = (ui: ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
  );
const type = (label: RegExp | string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

const account = {
  id: "a1",
  kind: "bank",
  holderName: "Ramesh Sharma",
  masked: "XXXX6789",
  ifsc: "HDFC0000053",
  status: "approved",
  rejectReason: null,
  addedAt: "2026-12-28T10:00:00Z",
  decidedAt: null,
};
const balance = { owedPaise: 50000, availablePaise: 30000, heldPaise: 20000, onTheWayPaise: 0 };
const summary = {
  ready: true,
  testMode: true,
  balance,
  account: null,
  pendingAccount: null,
  rejectedAccount: null,
  terms: {
    isEnabled: true,
    holdDays: 0,
    minPayoutPaise: 10000,
    commissionBps: 0,
    commissionTaxBps: 1800,
    isPaused: false,
    pauseReason: null,
  },
};
const shop = {
  store: { id: "s1", name: "Sharma Kirana", city: "Ludhiana" },
  testMode: true,
  balance,
  account,
  pendingAccount: null,
  verifiedNames: { legalName: "Sharma Traders", ownerName: "Ramesh Sharma" },
  terms: { commissionBps: null, platformCommissionBps: 0, isPaused: false, pauseReason: null },
  payNowPaise: 30000,
  payouts: [],
  lines: [],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("a shop's payouts", () => {
  const open = (over = {}) => {
    vi.spyOn(payoutApi, "summary").mockResolvedValue({ ...summary, ...over } as never);
    vi.spyOn(payoutApi, "list").mockResolvedValue({ data: { payouts: [] } } as never);
    show(<PayoutsPage />);
  };

  it("shows what is ready, what waits, and that it is only a test", async () => {
    open();
    expect(await screen.findByText("₹300.00")).toBeTruthy();
    expect(screen.getByText("₹200.00")).toBeTruthy();
    expect(screen.getByText("Test mode")).toBeTruthy();
  });

  it("takes a bank account only when both numbers match", async () => {
    const save = vi.spyOn(payoutApi, "saveAccount").mockResolvedValue(summary as never);
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
    type("Account holder’s name", "Ramesh Sharma");
    type("Account number", "50100123456789");
    type("Account number again", "50100123456780");
    type("IFSC", "hdfc0000053");
    fireEvent.click(screen.getByRole("button", { name: "Save account" }));
    expect(screen.getByRole("alert").textContent).toMatch(/not the same/);
    expect(save).not.toHaveBeenCalled();
    type("Account number again", "50100123456789");
    fireEvent.click(screen.getByRole("button", { name: "Save account" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith("s1", {
        kind: "bank",
        holderName: "Ramesh Sharma",
        accountNumber: "50100123456789",
        ifsc: "HDFC0000053",
      }),
    );
  });

  it("says so when payouts are not set up", async () => {
    vi.spyOn(payoutApi, "summary").mockResolvedValue({ ready: false });
    show(<PayoutsPage />);
    expect(await screen.findByText("Payouts are not available yet")).toBeTruthy();
  });
});

describe("the admin payouts page", () => {
  const open = async (over = {}) => {
    vi.spyOn(adminApi, "payoutOverview").mockResolvedValue({
      ready: true,
      testMode: true,
      provider: "mock",
      settings: {
        isEnabled: false,
        startsAt: null,
        commissionBps: 0,
        commissionTaxBps: 1800,
        holdDays: 0,
        minPayoutPaise: 10000,
      },
      totals: {
        owedPaise: 50000,
        overpaidPaise: 0,
        onTheWayPaise: 0,
        paid30DaysPaise: 0,
        commission30DaysPaise: 0,
        commissionTax30DaysPaise: 0,
        accountsWaiting: 0,
        needsAttention: 0,
        heldOrders: 0,
      },
    });
    vi.spyOn(adminApi, "payoutShops").mockResolvedValue({
      data: {
        shops: [
          {
            store: shop.store,
            owedPaise: 50000,
            availablePaise: 30000,
            onTheWayPaise: 0,
            account: "XXXX6789",
            accountWaiting: false,
            isPaused: false,
            commissionBps: null,
            lastPayout: null,
            needsAttention: false,
          },
        ],
      },
    } as never);
    vi.spyOn(adminApi, "payoutShop").mockResolvedValue({ ...shop, ...over } as never);
    show(<PayoutsAdminPage />);
    return screen.findByRole("button", { name: /Open Sharma Kirana/ });
  };

  it("pays exactly the amount shown, after a second click", async () => {
    const pay = vi.spyOn(adminApi, "payShop").mockResolvedValue(shop as never);
    fireEvent.click(await open());
    fireEvent.click(await screen.findByRole("button", { name: "Pay ₹300.00 now" }));
    expect(pay).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Yes, send it" }));
    await waitFor(() => expect(pay).toHaveBeenCalledWith("s1", 30000));
  });

  it("offers no payment while an earlier one has to be checked", async () => {
    fireEvent.click(
      await open({
        payouts: [
          {
            id: "p1",
            amountPaise: 30000,
            status: "failed",
            statusLabel: "Did not go through",
            account: null,
            bankReference: null,
            failureReason: null,
            createdAt: "2026-12-28T10:00:00Z",
            paidAt: null,
            source: "system",
            partnerReference: null,
            reviewNote: "Check it with them.",
          },
        ],
      }),
    );
    const review = vi.spyOn(adminApi, "reviewPayout").mockResolvedValue(shop as never);
    const done = await screen.findByRole("button", { name: "Mark as checked" });
    type("How do you know?", "Asked the bank");
    // Which way it went has to be said; there is no default.
    expect((done as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/The shop was paid/));
    expect(screen.queryByRole("button", { name: /^Pay ₹/ })).toBeNull();
    fireEvent.click(done);
    await waitFor(() =>
      expect(review).toHaveBeenCalledWith("p1", { wasPaid: true, note: "Asked the bank" }),
    );
  });

  it("turns percent and rupees into whole numbers", async () => {
    await open();
    const save = vi.spyOn(adminApi, "savePayoutSettings").mockResolvedValue({} as never);
    fireEvent.click(screen.getByRole("button", { name: "Payout rules" }));
    fireEvent.click(screen.getByLabelText("Send payouts to shops"));
    type(/CPSE commission/, "2.55");
    type(/Smallest payout/, "250");
    fireEvent.click(screen.getByRole("button", { name: "Save rules" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        isEnabled: true,
        commissionBps: 255,
        commissionTaxBps: 1800,
        holdDays: 0,
        minPayoutPaise: 25000,
      }),
    );
  });
});
