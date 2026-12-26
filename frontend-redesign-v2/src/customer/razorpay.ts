/**
 * Opens Razorpay Checkout (item M6). Their script is loaded only when a
 * customer actually pays with it. What comes back here proves nothing by
 * itself: the server checks the signature and asks Razorpay.
 */

export type RazorpayPayload = {
  provider: "razorpay";
  keyId: string;
  providerRef: string;
  amountPaise: number;
  currency: string;
  orderNumber: string;
};

export type RazorpayAnswer = { razorpayPaymentId: string; razorpaySignature: string };

type Checkout = { open: () => void };
type CheckoutOptions = {
  key: string;
  order_id: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  handler: (response: { razorpay_payment_id: string; razorpay_signature: string }) => void;
  modal: { ondismiss: () => void; confirm_close: boolean };
};
type RazorpayWindow = Window & { Razorpay?: new (options: CheckoutOptions) => Checkout };

const SCRIPT = "https://checkout.razorpay.com/v1/checkout.js";
let loading: Promise<void> | null = null;

function loadCheckout(): Promise<void> {
  if ((window as RazorpayWindow).Razorpay) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      // Let the next press of "Pay" try again.
      loading = null;
      script.remove();
      reject(new Error("The payment window could not load. Check your connection and try again."));
    };
    document.head.appendChild(script);
  });
  return loading;
}

/** Resolves with the payment's proof, or null when the customer closes the window. */
export async function openRazorpay(payload: RazorpayPayload): Promise<RazorpayAnswer | null> {
  await loadCheckout();
  const Razorpay = (window as RazorpayWindow).Razorpay;
  if (!Razorpay) throw new Error("The payment window could not load. Please try again.");
  return new Promise((resolve) => {
    new Razorpay({
      key: payload.keyId,
      order_id: payload.providerRef,
      amount: payload.amountPaise,
      currency: payload.currency,
      name: "CPSE",
      description: `Order ${payload.orderNumber}`,
      handler: (response) =>
        resolve({
          razorpayPaymentId: response.razorpay_payment_id,
          razorpaySignature: response.razorpay_signature,
        }),
      modal: { ondismiss: () => resolve(null), confirm_close: true },
    }).open();
  });
}
