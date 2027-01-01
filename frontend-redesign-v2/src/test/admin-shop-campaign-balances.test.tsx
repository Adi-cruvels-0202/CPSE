import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ShopCampaignBalances } from "@/admin/ShopCampaignBalances";
import { adminApi, type ShopCampaignBalance, type ShopCampaignStatement } from "@/admin/adminApi";

vi.mock("@/merchant/hooks/useToast", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

const sharma: ShopCampaignBalance = {
  storeId: "s1",
  storeName: "Sharma Kirana",
  chargedPaise: 180000,
  refundedPaise: 60000,
  collectedPaise: 0,
  waivedPaise: 0,
  creditPaidPaise: 0,
  correctedCollectedPaise: 0,
  correctedWaivedPaise: 0,
  correctedCreditPaidPaise: 0,
  waiverReleasedPaise: 0,
  waivedOpenPaise: 0,
  owedPaise: 120000,
  grants: 3,
  lastGrantAt: "2026-12-20T10:00:00Z",
  lastSettlementAt: null,
};
const statement: ShopCampaignStatement = {
  balance: sharma,
  campaigns: [
    {
      id: "c1",
      name: "Shop week",
      startsAt: "2026-12-01T00:00:00Z",
      endsAt: "2026-12-31T00:00:00Z",
      isActive: true,
      approved: true,
      coinsGiven: 9000,
      coinsTakenBack: 3000,
      chargedPaise: 180000,
      refundedPaise: 60000,
    },
  ],
  settlements: [],
};

const show = (canRecord: boolean) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ShopCampaignBalances canRecord={canRecord} />
    </QueryClientProvider>,
  );

describe("Admin → Finance → what shops owe", () => {
  beforeEach(() => {
    vi.spyOn(adminApi, "shopCampaignBalances").mockResolvedValue({
      ready: true,
      shops: [sharma, { ...sharma, storeId: "s2", storeName: "Gupta Stores", owedPaise: -5000 }],
      totals: { owedPaise: 120000, creditPaise: 5000, collectedPaise: 0, waivedPaise: 0 },
    });
    vi.spyOn(adminApi, "shopCampaignStatement").mockResolvedValue(statement);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("lists balances in words and records a collection once, with a key", async () => {
    const settle = vi
      .spyOn(adminApi, "settleShopCampaigns")
      .mockResolvedValue({ ...statement, settlementId: "x" });
    show(true);
    expect(await screen.findByText("₹1,200.00 owed")).toBeInTheDocument();
    expect(screen.getByText("₹50.00 credit to the shop")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open Sharma Kirana" }));
    expect(await screen.findByText("Shop week")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Record collection" }));
    const amount = screen.getByLabelText("Amount (₹)");
    expect(amount).toHaveValue("1200.00");
    fireEvent.change(amount, { target: { value: "1300" } });
    expect(screen.getByRole("alert")).toHaveTextContent("no more than that");
    fireEvent.change(amount, { target: { value: "500" } });
    fireEvent.change(screen.getByLabelText("Payment reference (UTR or receipt number)"), {
      target: { value: "UTR123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record collection" }));
    await waitFor(() => expect(settle).toHaveBeenCalledTimes(1));
    expect(settle).toHaveBeenCalledWith("s1", {
      kind: "collected",
      amountPaise: 50000,
      reference: "UTR123",
      idempotencyKey: expect.any(String),
    });
  });

  it("retries with the same key after a failed attempt, even after cancel and reopen", async () => {
    const settle = vi
      .spyOn(adminApi, "settleShopCampaigns")
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValue({ ...statement, settlementId: "x" });
    show(true);
    fireEvent.click(await screen.findByRole("button", { name: "Open Sharma Kirana" }));
    await screen.findByText("Shop week");
    const writeOff = async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Write off" })[0]);
      const form = await screen.findByRole("form", { name: "Write off" });
      fireEvent.change(within(form).getByRole("textbox", { name: "Why" }), {
        target: { value: "Goodwill" },
      });
      fireEvent.click(within(form).getByRole("button", { name: "Write off" }));
    };
    await writeOff();
    await waitFor(() => expect(settle).toHaveBeenCalledTimes(1));
    fireEvent.click(
      within(screen.getByRole("form", { name: "Write off" })).getByRole("button", {
        name: "Cancel",
      }),
    );
    await writeOff();
    await waitFor(() => expect(settle).toHaveBeenCalledTimes(2));
    const [first, second] = settle.mock.calls.map((c) => c[1].idempotencyKey);
    expect(second).toBe(first);
  });

  it("corrects an entry, never by more than is left of it", async () => {
    vi.spyOn(adminApi, "shopCampaignStatement").mockResolvedValue({
      ...statement,
      settlements: [
        {
          id: "p1",
          kind: "collected",
          amountPaise: 50000,
          correctsId: null,
          openPaise: null,
          owedBeforePaise: 120000,
          reference: "UTR1",
          note: null,
          recordedBy: "Finance",
          at: "2026-12-21T10:00:00Z",
        },
        {
          id: "k1",
          kind: "correction",
          amountPaise: 20000,
          correctsId: "p1",
          openPaise: null,
          owedBeforePaise: 70000,
          reference: null,
          note: "Part bounced",
          recordedBy: "Finance",
          at: "2026-12-22T10:00:00Z",
        },
      ],
    });
    const settle = vi
      .spyOn(adminApi, "settleShopCampaigns")
      .mockResolvedValue({ ...statement, settlementId: "x" });
    show(true);
    fireEvent.click(await screen.findByRole("button", { name: "Open Sharma Kirana" }));
    fireEvent.click(await screen.findByRole("button", { name: "Correct" }));
    expect(screen.getByLabelText("Amount (₹)")).toHaveValue("300.00");
    fireEvent.change(screen.getByLabelText("Why"), { target: { value: "Rest bounced" } });
    fireEvent.click(screen.getByRole("button", { name: "Record correction" }));
    await waitFor(() => expect(settle).toHaveBeenCalledTimes(1));
    expect(settle).toHaveBeenCalledWith("s1", {
      kind: "correction",
      amountPaise: 30000,
      note: "Rest bounced",
      correctsId: "p1",
      idempotencyKey: expect.any(String),
    });
  });

  it("does not offer recording without the permission", async () => {
    show(false);
    fireEvent.click(await screen.findByRole("button", { name: "Open Sharma Kirana" }));
    expect(await screen.findByText("Shop week")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Record collection" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Write off" })).toBeNull();
  });
});
