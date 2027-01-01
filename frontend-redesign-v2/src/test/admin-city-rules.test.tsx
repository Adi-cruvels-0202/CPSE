import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CityRules, describeRule } from "@/admin/AdminCityRules";
import { adminApi, type CityRule, type RewardSettings } from "@/admin/adminApi";

vi.mock("@/merchant/hooks/useToast", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

const blank = {
  earningEnabled: null,
  earnCoinsPer100: null,
  minOrderPaiseToEarn: null,
  maxCoinsPerOrder: null,
  redemptionEnabled: null,
  maxRedeemPercent: null,
  minOrderPaiseToRedeem: null,
  maxRedeemCoinsPerOrder: null,
  maxRedeemPaisePerOrder: null,
};
const chennai: CityRule = {
  ...blank,
  city: "chennai",
  shops: 4,
  updatedAt: "2026-12-28T10:00:00Z",
  earnCoinsPer100: 5,
  redemptionEnabled: false,
};
const settings = {
  isActive: true,
  earnCoinsPer100: 2,
  coinValuePaise: 20,
  minOrderPaiseToEarn: 0,
  maxCoinsPerOrder: null,
  redemptionEnabled: true,
  maxRedeemPercent: 20,
  minOrderPaiseToRedeem: 0,
  maxRedeemCoinsPerOrder: null,
  maxRedeemPaisePerOrder: null,
} as unknown as RewardSettings;

const show = (ui: ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

describe("Admin coin rules by city", () => {
  beforeEach(() => {
    vi.spyOn(adminApi, "cityRules").mockResolvedValue({
      rules: [chennai],
      cities: [
        { city: "chennai", shops: 4 },
        { city: "ludhiana", shops: 2 },
      ],
    });
    vi.spyOn(adminApi, "rewardSettings").mockResolvedValue({ settings });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("says in words what a city changes", () => {
    expect(describeRule(chennai)).toBe("5 coins per ₹100 · coins cannot be used");
    expect(describeRule({ ...chennai, ...blank })).toBe("Same as the platform");
  });

  it("lists cities with their own rules, and saves blanks as the platform setting", async () => {
    const save = vi
      .spyOn(adminApi, "saveCityRule")
      .mockResolvedValue({ rule: { ...chennai, city: "ludhiana" } });
    show(<CityRules canConfigure />);
    expect(await screen.findByText("Chennai")).toBeInTheDocument();
    expect(screen.getByText("5 coins per ₹100 · coins cannot be used")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Set rules for a city"), {
      target: { value: "Ludhiana" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.change(await screen.findByLabelText("Coins per ₹100 spent"), {
      target: { value: "4" },
    });
    fireEvent.change(screen.getByLabelText("Biggest coin discount on one order (₹)"), {
      target: { value: "50" },
    });
    fireEvent.change(screen.getByLabelText("Earning coins on orders"), { target: { value: "on" } });
    fireEvent.click(screen.getByRole("button", { name: "Save rules for Ludhiana" }));

    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save).toHaveBeenCalledWith("ludhiana", {
      ...blank,
      earningEnabled: true,
      earnCoinsPer100: 4,
      maxRedeemPaisePerOrder: 5000,
    });
  });

  it("hides the editing controls without the permission", async () => {
    show(<CityRules canConfigure={false} />);
    expect(await screen.findByText("Chennai")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByLabelText("Set rules for a city")).toBeNull();
  });
});
