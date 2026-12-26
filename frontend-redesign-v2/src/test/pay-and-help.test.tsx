import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { PayAndHelp } from "@/customer/components/PayAndHelp";

afterEach(cleanup);

describe("Ways to pay and help on the shop page", () => {
  it("lists what the shop takes and links its phone and email", () => {
    render(
      <PayAndHelp
        store={{
          payment: { cashOnDelivery: true, online: true, khata: true },
          fulfilment: { pickupEnabled: true, deliveryEnabled: true },
          contact: { phone: "+919812300000", email: "shop@example.com" },
        }}
      />,
    );
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Cash on pickup or delivery",
      "Pay online",
      "Khata, if you have one here",
    ]);
    expect(screen.getByRole("link", { name: "Call +919812300000" })).toHaveAttribute(
      "href",
      "tel:+919812300000",
    );
    expect(screen.getByRole("link", { name: "Email shop@example.com" })).toHaveAttribute(
      "href",
      "mailto:shop@example.com",
    );
  });

  it("shows only what is switched on, and says so when there is no contact", () => {
    render(
      <PayAndHelp
        store={{
          payment: { cashOnDelivery: true, online: false, khata: false },
          fulfilment: { pickupEnabled: true, deliveryEnabled: false },
          contact: { phone: null, email: null },
        }}
      />,
    );
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Cash on pickup"]);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText(/hasn’t added a phone number or email/)).toBeInTheDocument();
  });
});
