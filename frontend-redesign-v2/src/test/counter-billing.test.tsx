import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { categoryApi, productApi, saleApi, stockApi, storeApi } from "@/merchant/api/endpoints";
import { ApiError } from "@/merchant/api/client";
import { automationApi } from "@/merchant/api/ops";
import NewSalePage from "@/merchant/features/sales/NewSalePage";
import SalesHistoryPage from "@/merchant/features/sales/SalesHistoryPage";
import { newCodes } from "@/merchant/features/sales/scanGate";
import { matchSpoken, parseSpoken } from "@/merchant/features/sales/voiceBill";
import { SalesSummary } from "@/merchant/screens/SalesSummary";

vi.mock("@/merchant/hooks/useToast", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/merchant/hooks/useStore", () => ({ useActiveStore: () => ({ activeStoreId: "s1" }) }));
vi.mock("@/merchant/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@/merchant/features/products/ProductsPage", () => ({ CreateProductModal: () => null }));

const show = (ui: ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

const soap = {
  id: "p1",
  name: "Soap",
  isActive: true,
  categoryId: null,
  images: [],
  taxPercent: 0,
  trackInventory: true,
  variants: [
    {
      id: "v1",
      name: "Default",
      sku: "SOAP",
      barcode: "890100",
      isActive: true,
      pricePaise: 4000,
      availableQuantity: 5,
    },
  ],
};
const store = {
  id: "s1",
  slug: "nagon",
  name: "Nagon Store",
  phone: "9365056358",
  address: null,
  timezone: "Asia/Kolkata",
  isPublished: true,
};
const saleOf = (paidPaise: number) => ({
  id: "x1",
  invoiceNumber: "INV-000007",
  paymentMethod: "upi",
  payment: {
    status: paidPaise === 5000 ? "paid" : "part_paid",
    paidPaise,
    balancePaise: 5000 - paidPaise,
  },
  payments: [
    { id: "m1", amountPaise: paidPaise, paymentMethod: "upi", at: "2026-12-26T06:00:00Z" },
  ],
  customerName: null,
  customerPhone: "9800000001",
  notes: null,
  totals: { subtotalPaise: 5000, discountPaise: 0, taxPaise: 0, totalPaise: 5000 },
  itemCount: 2,
  items: [
    { id: "i1", productName: "Soap", variantName: null, quantity: 1, unitPricePaise: 4000 },
    { id: "i2", productName: "Loose sugar", variantName: null, quantity: 1, unitPricePaise: 1000 },
  ],
  createdAt: "2026-12-26T06:00:00Z",
});

beforeEach(() => {
  vi.spyOn(productApi, "all").mockResolvedValue([soap] as never);
  vi.spyOn(stockApi, "levels").mockResolvedValue({
    levels: [{ variantId: "v1", quantityOnHand: 5, reservedQuantity: 0 }],
  });
  vi.spyOn(categoryApi, "list").mockResolvedValue({ categories: [] } as never);
  vi.spyOn(storeApi, "get").mockResolvedValue({ store } as never);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function billWithTwoItems() {
  show(<NewSalePage />);
  await waitFor(() => expect(productApi.all).toHaveBeenCalled());
  const box = screen.getByLabelText("Search products");
  fireEvent.change(box, { target: { value: "890100" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await screen.findByRole("button", { name: "Remove Soap" });
  fireEvent.click(screen.getByRole("button", { name: "Type an item" }));
  fireEvent.change(screen.getByLabelText("Item name"), { target: { value: "Loose sugar" } });
  fireEvent.change(screen.getByLabelText(/Price of one/), { target: { value: "10" } });
  fireEvent.click(screen.getByRole("button", { name: "Add to bill" }));
  fireEvent.click(screen.getByRole("button", { name: /Take payment · ₹50.00/ }));
  return within(screen.getByRole("dialog", { name: "Payment" }));
}

describe("Counter bill", () => {
  it("scan, type, part payment by UPI, receipt, print", async () => {
    const create = vi
      .spyOn(saleApi, "create")
      .mockResolvedValue({ sale: saleOf(3000), replayed: false } as never);
    const print = vi.spyOn(window, "print").mockImplementation(() => undefined);
    const pay = await billWithTwoItems();
    fireEvent.click(pay.getByRole("button", { name: "UPI" }));
    fireEvent.click(pay.getByRole("button", { name: "Part payment" }));
    fireEvent.change(pay.getByLabelText(/Amount received/), { target: { value: "30" } });
    expect(pay.getByRole("button", { name: "Complete sale" })).toBeDisabled(); // no mobile number yet
    fireEvent.change(pay.getByLabelText(/mobile number/), { target: { value: "98000 00001" } });
    fireEvent.click(pay.getByRole("button", { name: "Complete sale" }));

    await screen.findByText("Part paid — INV-000007");
    expect(create.mock.calls[0][1]).toEqual({
      items: [
        { variantId: "v1", quantity: 1 },
        { name: "Loose sugar", pricePaise: 1000, quantity: 1 },
      ],
      paymentMethod: "upi",
      paidPaise: 3000,
      customerName: null,
      customerPhone: "9800000001",
      discountPaise: 0,
      expectedTotalPaise: 5000,
    });
    expect((await screen.findAllByText("Balance to pay"))[0]).toBeInTheDocument();
    expect(screen.getAllByTitle("Nagon Store on CPSE")[0]).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Print receipt" }));
    expect(print).toHaveBeenCalledOnce();
  });

  it("full payment sends no amount, and works out the change", async () => {
    const create = vi
      .spyOn(saleApi, "create")
      .mockResolvedValue({ sale: saleOf(5000), replayed: false } as never);
    const pay = await billWithTwoItems();
    fireEvent.change(pay.getByLabelText(/Amount received/), { target: { value: "40" } });
    expect(pay.getByRole("button", { name: "Complete sale" })).toBeDisabled();
    fireEvent.change(pay.getByLabelText(/Amount received/), { target: { value: "100" } });
    expect(pay.getByRole("status")).toHaveTextContent("Give back ₹50.00");
    fireEvent.click(pay.getByRole("button", { name: "Complete sale" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][1]).not.toHaveProperty("paidPaise");
  });
});

describe("Catalogue and stock", () => {
  it("opens from a button, and the stock left follows the bill and other phones", async () => {
    show(<NewSalePage />);
    await waitFor(() => expect(productApi.all).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Soap/ })).toBeNull(); // not on the till itself
    fireEvent.click(screen.getByRole("button", { name: "Browse products" }));
    const list = within(screen.getByRole("dialog", { name: "Products" }));
    fireEvent.click(await list.findByRole("button", { name: /Soap.*5 left/ }));
    expect(list.getByRole("button", { name: /Soap.*1 in bill.*4 left/ })).toBeInTheDocument();
    // Four of the five are ordered online meanwhile.
    vi.mocked(stockApi.levels).mockResolvedValue({
      levels: [{ variantId: "v1", quantityOnHand: 5, reservedQuantity: 4 }],
    });
    vi.setSystemTime(Date.now() + 6_000);
    fireEvent(window, new Event("visibilitychange"));
    expect(await list.findByRole("button", { name: /Soap.*None left/ })).toBeDisabled();
  });
});

describe("When something goes wrong", () => {
  it("a changed price goes back to the bill with the new total, and nothing is saved", async () => {
    const create = vi
      .spyOn(saleApi, "create")
      .mockRejectedValue(
        new ApiError({ status: 409, code: "TOTAL_CHANGED", message: "A price has changed" }),
      );
    const pay = await billWithTwoItems();
    vi.mocked(productApi.all).mockResolvedValue([
      { ...soap, variants: [{ ...soap.variants[0], pricePaise: 6000 }] },
    ] as never);
    fireEvent.click(pay.getByRole("button", { name: "Complete sale" }));
    await screen.findByRole("button", { name: /Take payment · ₹70.00/ });
    expect(create).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: "Payment" })).toBeNull();
  });

  it("a lost answer while collecting a balance waits for the real balance", async () => {
    vi.spyOn(saleApi, "list").mockResolvedValue({
      data: { sales: [saleOf(1000)] },
      meta: { page: 1, totalPages: 1, total: 1 },
    } as never);
    const get = vi.spyOn(saleApi, "get").mockResolvedValue({ sale: saleOf(1000) } as never);
    vi.spyOn(saleApi, "pay").mockRejectedValue(new Error("network"));
    show(<SalesHistoryPage />);
    fireEvent.click(
      (await screen.findAllByRole("button", { name: /View|Open|INV-000007|Details/ }))[0],
    );
    const amount = await screen.findByLabelText(/Amount received/);
    expect(amount).toHaveValue("40.00");
    get.mockResolvedValue({ sale: saleOf(3000) } as never); // it was saved after all
    fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
    await waitFor(() => expect(screen.getByLabelText(/Amount received/)).toHaveValue("20.00"));
  });

  it("offline, a remembered balance cannot be paid", async () => {
    vi.spyOn(saleApi, "list").mockResolvedValue({
      data: { sales: [saleOf(1000)] },
      meta: { page: 1, totalPages: 1, total: 1 },
    } as never);
    vi.spyOn(saleApi, "get").mockResolvedValue({ sale: saleOf(1000) } as never);
    show(<SalesHistoryPage />);
    const open = async () =>
      fireEvent.click(
        (await screen.findAllByRole("button", { name: /View|Open|INV-000007|Details/ }))[0],
      );
    await open();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Record payment" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    onlineManager.setOnline(false);
    try {
      await open();
      expect(await screen.findByRole("button", { name: "Record payment" })).toBeDisabled();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("stock sold out elsewhere never leaves a line at 0", async () => {
    vi.mocked(stockApi.levels).mockResolvedValue({
      levels: [{ variantId: "v1", quantityOnHand: 5, reservedQuantity: 0 }],
    });
    show(<NewSalePage />);
    await waitFor(() => expect(productApi.all).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Browse products" }));
    const soapRow = await screen.findByRole("button", { name: /Soap.*5 left/ });
    fireEvent.click(soapRow);
    fireEvent.click(soapRow);
    fireEvent.click(soapRow);
    fireEvent.click(screen.getByRole("button", { name: "Back to bill" }));
    vi.mocked(stockApi.levels).mockResolvedValue({
      levels: [{ variantId: "v1", quantityOnHand: 5, reservedQuantity: 5 }],
    });
    vi.setSystemTime(Date.now() + 6_000);
    fireEvent(window, new Event("visibilitychange"));
    await screen.findByText(/Only 0 left now/);
    fireEvent.click(screen.getByRole("button", { name: "One fewer" }));
    expect(screen.getByText(/Only 0 left now/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "One fewer" }));
    expect(screen.queryByText(/Only 0 left now/)).toBeNull();
  });

  it("an item held in front of the camera counts once, even beside another code", () => {
    const seen = new Map<string, number>();
    const added = [["A"], ["B"], ["A"], [], ["A", "B"], ["A"]].flatMap((frame, i) =>
      newCodes(seen, frame, i * 250),
    );
    expect(added).toEqual(["A", "B"]);
    expect(newCodes(seen, ["A"], 10_000)).toEqual(["A"]);
  });
});

describe("Voice bill", () => {
  it("hears items and quantities, and keeps sizes in the name", () => {
    expect(parseSpoken("two Parle-G and milk 1 litre, do biscuit 5 eggs")).toEqual([
      { quantity: 2, name: "parle g" },
      { quantity: 1, name: "milk 1 litre" },
      { quantity: 2, name: "biscuit" },
      { quantity: 5, name: "eggs" },
    ]);
  });
  it("finds the one product meant, and reports several when unsure", () => {
    const products = ["Parle-G", "Amul Milk", "Mother Dairy Milk", "Eggs"].map((productName) => ({
      productName,
      variantName: null,
    }));
    expect(matchSpoken("parle g", products).map((p) => p.productName)).toEqual(["Parle-G"]);
    expect(matchSpoken("milk", products)).toHaveLength(2);
    expect(matchSpoken("bread", products)).toEqual([]);
  });
});

describe("Sales summary", () => {
  it("shows cash and UPI, and asks for the chosen day", async () => {
    const get = vi.spyOn(automationApi, "analytics").mockResolvedValue({
      analytics: {
        sales: {
          grossSalesPaise: 9000,
          counterSales: 2,
          counterReceived: { cashPaise: 4000, upiPaise: 5000, cardPaise: 0, otherPaise: 0 },
        },
        products: {
          bestSellers: [],
          categories: [{ categoryId: "c", name: "Snacks", units: 1, revenuePaise: 9000 }],
        },
      },
    } as never);
    show(<SalesSummary storeId="s1" today="2026-12-01" />);
    expect(await screen.findByText("₹40.00")).toBeInTheDocument();
    expect(screen.getByText("Snacks")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Yesterday" }));
    await waitFor(() =>
      expect(get).toHaveBeenLastCalledWith("s1", { from: "2026-11-30", to: "2026-11-30" }),
    );
  });
});
