import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RewardAnalyticsView } from "@/admin/AdminRewardAnalytics";
import { adminApi, type RewardAnalytics } from "@/admin/adminApi";

const zeroTotals: RewardAnalytics["totals"] = {
  earned: 0,
  bonus: 0,
  campaign: 0,
  usedAtShops: 0,
  returnedAtShops: 0,
  usedForVouchers: 0,
  returnedForVouchers: 0,
  reversed: 0,
  expired: 0,
  adjustedIn: 0,
  adjustedOut: 0,
  ordersEarning: 0,
  ordersWithCoins: 0,
  coinDiscountPaise: 0,
  coinDiscountPlatformPaise: 0,
  coinDiscountMerchantPaise: 0,
  voucherValuePaise: 0,
  couponUses: 0,
  couponUsesReversed: 0,
  couponDiscountPaise: 0,
  couponWaivedDeliveryPaise: 0,
};
const empty: RewardAnalytics = {
  from: "2026-12-01",
  to: "2026-12-28",
  coinValuePaise: 20,
  totals: zeroTotals,
  byCity: [],
  byShopType: [],
  byDay: [],
  coinCampaigns: [],
  couponCampaigns: [],
  coupons: [],
};
const busy: RewardAnalytics = {
  ...empty,
  totals: {
    ...zeroTotals,
    earned: 12,
    bonus: 20,
    campaign: 12,
    usedAtShops: 40,
    returnedAtShops: 10,
    ordersWithCoins: 2,
    couponUses: 1,
    couponDiscountPaise: 5000,
  },
  byCity: [
    {
      key: "ludhiana",
      earned: 12,
      bonus: 20,
      campaign: 12,
      used: 30,
      reversed: 0,
      ordersEarning: 1,
      ordersWithCoins: 1,
      coinDiscountPaise: 600,
      couponUses: 1,
      couponDiscountPaise: 5000,
      couponWaivedDeliveryPaise: 0,
    },
  ],
  coinCampaigns: [
    {
      id: "c1",
      name: "Diwali double coins",
      kind: "multiplier",
      fundedBy: "cpse",
      storeName: null,
      startsAt: "2026-12-01T00:00:00Z",
      endsAt: "2026-12-31T00:00:00Z",
      isActive: true,
      approved: true,
      givenCoins: 12,
      givenValuePaise: 240,
      takenBackCoins: 0,
      customers: 1,
      orders: 1,
      budgetCoins: 1000,
      spentCoins: 12,
      leftCoins: 988,
    },
  ],
};

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RewardAnalyticsView shopTypes={{ grocery: "Grocery" }} />
    </QueryClientProvider>,
  );

describe("Admin reward analytics", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows coins given and used, campaign budgets and cities", async () => {
    vi.spyOn(adminApi, "rewardAnalytics").mockResolvedValue(busy);
    show();
    expect(await screen.findByText("12 earned · 20 bonus · 12 campaign")).toBeInTheDocument();
    expect(screen.getByText("12 earned · 20 bonus · 12 campaign")).toBeInTheDocument();
    expect(screen.getByText("Diwali double coins")).toBeInTheDocument();
    expect(screen.getByText("12 of 1,000 coins used · 988 left")).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: "Diwali double coins: 1% of the budget used" }),
    ).toBeInTheDocument();
    const city = screen.getByRole("heading", { name: "By city" }).closest("section")!;
    expect(within(city).getByText("Ludhiana")).toBeInTheDocument();
  });

  it("asks again for the dates chosen, and says when nothing happened", async () => {
    const load = vi.spyOn(adminApi, "rewardAnalytics").mockResolvedValue(empty);
    show();
    expect(
      await screen.findByText("Nothing happened with rewards in these dates"),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-11-30" } });
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith("2026-11-01", "2026-11-30"));
  });
});
