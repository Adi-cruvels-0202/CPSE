import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openRazorpay, type RazorpayPayload } from "@/customer/razorpay";

type Options = {
  key: string;
  order_id: string;
  amount: number;
  handler: (r: Record<string, string>) => void;
  modal: { ondismiss: () => void };
};
const payload: RazorpayPayload = {
  provider: "razorpay",
  keyId: "rzp_test_abc",
  providerRef: "order_1",
  amountPaise: 24900,
  currency: "INR",
  orderNumber: "CP-1",
};
let opened: Options | undefined;

beforeEach(() => {
  opened = undefined;
  vi.stubGlobal(
    "Razorpay",
    class {
      constructor(private options: Options) {}
      open() {
        opened = this.options;
      }
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const whenOpen = () => vi.waitFor(() => expect(opened).toBeDefined());

describe("Razorpay Checkout", () => {
  it("opens on the server’s order and hands back the proof", async () => {
    const result = openRazorpay(payload);
    await whenOpen();
    expect(opened).toMatchObject({ key: "rzp_test_abc", order_id: "order_1", amount: 24900 });
    opened?.handler({ razorpay_payment_id: "pay_1", razorpay_signature: "sig" });
    expect(await result).toEqual({ razorpayPaymentId: "pay_1", razorpaySignature: "sig" });
  });

  it("closing it is not a payment", async () => {
    const result = openRazorpay(payload);
    await whenOpen();
    opened?.modal.ondismiss();
    expect(await result).toBeNull();
  });

  it("says so when their script cannot load, and tries again next time", async () => {
    vi.unstubAllGlobals();
    const add = vi.spyOn(document.head, "appendChild").mockImplementation((node) => {
      queueMicrotask(() => (node as HTMLScriptElement).onerror?.(new Event("error")));
      return node;
    });
    await expect(openRazorpay(payload)).rejects.toThrow(/could not load/);
    await expect(openRazorpay(payload)).rejects.toThrow(/could not load/);
    expect(add).toHaveBeenCalledTimes(2);
    add.mockRestore();
  });
});
