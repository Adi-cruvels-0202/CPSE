import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CoinsChoice, clampCoins } from "@/customer/components/CoinsChoice";

afterEach(cleanup);

/** What the quote says when cash or khata is chosen. */
const cash = {
  availableCoins: 200,
  maxRedeemableCoins: 0,
  coinValuePaise: 20,
  coinsUsed: 0,
  discountPaise: 0,
  canUse: false,
  reason: "online_only",
};

describe("coins when the order is not paid online", () => {
  it("says to pay online instead of offering them", () => {
    render(<CoinsChoice coins={cash} redeemCoins={0} onChange={vi.fn()} />);
    expect(screen.getByText(/Pay online to use them/)).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("drops coins already chosen when the customer switches to cash", () => {
    expect(clampCoins(cash, 100)).toBe(0);
  });
});
