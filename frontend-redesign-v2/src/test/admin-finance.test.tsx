import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ToastProvider } from "@/merchant/hooks/useToast";
import type { FinanceReport } from "@/admin/adminApi";

const report: FinanceReport = {
  range: { from: "2026-12-10", to: "2026-12-11" },
  truncated: false,
  discounts: {
    coins: {
      orders: 3,
      coins: 190,
      discountPaise: 3800,
      cpsePaise: 3000,
      shopPaise: 800,
      reversedOrders: 1,
    },
    cpseCoupons: {
      uses: 1,
      discountPaise: 5000,
      shopDeliveryWaivedPaise: 2500,
      cpseDeliveryWaivedPaise: 0,
    },
    campaignCoins: {
      cpse: { grants: 1, coins: 300, coinsTakenBack: 0, valuePaise: 6000 },
      shops: { grants: 1, coins: 100, coinsTakenBack: 0, valuePaise: 2000 },
    },
    cpseFundedPaise: 16500,
    shopFundedPaise: 2800,
  },
  shops: [
    {
      storeId: "b",
      storeName: "Gupta Stores",
      orders: 1,
      coinDiscountPaise: 800,
      cpseCoinPaise: 400,
      shopCoinPaise: 400,
      cpseCouponPaise: 7500,
      shopCampaignPaise: 0,
      netDiscountFundingPaise: 7900,
    },
    {
      storeId: "a",
      storeName: "Sharma Kirana",
      orders: 2,
      coinDiscountPaise: 3000,
      cpseCoinPaise: 0,
      shopCoinPaise: 3000,
      cpseCouponPaise: 0,
      shopCampaignPaise: 2000,
      netDiscountFundingPaise: -2000,
    },
  ],
  vouchers: {
    issued: { count: 1, faceValuePaise: 50000, coinValuePaise: 52000 },
    issuing: { count: 0, faceValuePaise: 0, coinValuePaise: 0 },
    failed: { count: 0, faceValuePaise: 0, coinValuePaise: 0 },
    providerCostKnown: false,
  },
  riders: {
    earnedPaise: 8000,
    byKind: { delivery: 5000, cancellation: 3000 },
    paidOutPaise: 5000,
    payouts: 1,
    unpaidNowPaise: 7000,
    ridersOwed: 1,
    ridersBelowZero: { count: 0, amountPaise: 0 },
  },
  delivery: {
    customerFeePaise: 7000,
    partnerCostPaise: 6000,
    partnerCostAtRiskPaise: 0,
    riderPayPaise: 8000,
    riderAdjustmentsPaise: 0,
    marginPaise: -7000,
  },
  payments: {
    online: {
      count: 2,
      amountPaise: 40000,
      byProvider: { mock: { count: 2, amountPaise: 40000 } },
    },
    cash: { count: 1, amountPaise: 9000 },
    khata: { count: 0, amountPaise: 0 },
    refunded: { count: 1, amountPaise: 2500, byMethod: { provider: 2500 } },
    refundsFailed: { count: 0, amountPaise: 0 },
    refundsOpenNow: { count: 1, amountPaise: 1000 },
  },
};

vi.mock("@/admin/adminApi", () => ({
  adminApi: {
    finance: vi.fn(async () => ({ finance: report })),
    exportFinanceShops: vi.fn(),
    shopCampaignBalances: vi.fn(async () => ({
      ready: true,
      shops: [],
      totals: { owedPaise: 0, creditPaise: 0, collectedPaise: 0, waivedPaise: 0 },
    })),
  },
}));

const { FinancePage } = await import("@/admin/AdminFinance");

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <FinancePage />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("Admin → Finance", () => {
  it("shows who paid, the shop balances with their direction in words, and each money section", async () => {
    renderPage();
    expect(
      await screen.findByRole("heading", { name: "Discount funding by shop" }),
    ).toBeInTheDocument();

    const gupta = screen.getByRole("row", { name: /Gupta Stores/ });
    expect(within(gupta).getByText(/funded by CPSE/)).toBeInTheDocument();
    const sharma = screen.getByRole("row", { name: /Sharma Kirana/ });
    expect(within(sharma).getByText(/funded by the shop/)).toBeInTheDocument();

    for (const title of [
      "Who paid for discounts",
      "Rider pay",
      "Delivery fees and costs",
      "Brand vouchers",
      "Payments and refunds",
    ]) {
      expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    }
    expect(screen.getByText(/1 open now/)).toBeInTheDocument();
    expect(screen.getAllByText(/short/).length).toBeGreaterThan(0);
    expect(screen.getByText(/not stored yet, so the margin can't be shown/)).toBeInTheDocument();
    expect(screen.getByText(/Not a full settlement/)).toBeInTheDocument();
    expect(screen.getByText(/Cash at the counter or door/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download discount funding" })).toBeEnabled();
  });
});
