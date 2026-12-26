import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deliveryApi } from "@/merchant/api/ops";
import { DeliveryPanel } from "@/merchant/features/orders/DeliveryPanel";
import { DeliveryPreference } from "@/merchant/features/store/DeliveryPreference";

vi.mock("@/merchant/hooks/useToast", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

const show = (ui: ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Who delivers by default", () => {
  it("shows the saved choice and saves a new one as it is picked", async () => {
    vi.spyOn(deliveryApi, "preference").mockResolvedValue({ preference: "ask", deliveryOn: true });
    const save = vi
      .spyOn(deliveryApi, "savePreference")
      .mockResolvedValue({ preference: "cpse", deliveryOn: true });
    show(<DeliveryPreference storeId="s1" />);
    expect(await screen.findByRole("radio", { name: /Ask me on each order/ })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: /Always request CPSE delivery/ }));
    await waitFor(() => expect(save).toHaveBeenCalledWith("s1", "cpse"));
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: /Always request CPSE delivery/ })).toBeChecked(),
    );
  });

  it("is hidden while CPSE delivery is off", async () => {
    const get = vi
      .spyOn(deliveryApi, "preference")
      .mockResolvedValue({ preference: "ask", deliveryOn: false });
    show(<DeliveryPreference storeId="s1" />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("an order says the shop delivers it, and still offers a CPSE rider", async () => {
    vi.spyOn(deliveryApi, "get").mockResolvedValue({
      delivery: null,
      canRequest: true,
      deliveryOn: true,
      preference: "own",
    });
    show(<DeliveryPanel storeId="s1" orderId="o1" onChanged={() => {}} />);
    expect(await screen.findByText(/You deliver this one yourself/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Request CPSE delivery/ })).toBeEnabled();
  });
});
