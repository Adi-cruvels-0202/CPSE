import { useState } from "react";
import { createPortal } from "react-dom";
import { QRCodeSVG } from "qrcode.react";
import type { PaidBy, Sale, Store } from "../../api/types";
import { formatPaise } from "../../lib/money";
import { storeLink } from "../tools/SharePage";

/**
 * The customer's receipt, shown on screen and printed on a thermal roll. Every
 * figure comes from the saved sale. Printing goes through the phone's or
 * computer's own print screen, so any printer set up there works.
 */

export const METHOD_LABELS: Record<PaidBy, string> = {
  cash: "Cash",
  upi: "UPI",
  card: "Card",
  other: "Other",
};
export const STATUS_LABELS: Record<Sale["payment"]["status"], string> = {
  paid: "Paid",
  part_paid: "Part paid",
  unpaid: "Not paid",
};

/** Payments that were not undone. */
export const standingPayments = (sale: Sale) => {
  const undone = new Set((sale.payments ?? []).map((p) => p.reversesId).filter(Boolean));
  return (sale.payments ?? []).filter((p) => !p.reversesId && !undone.has(p.id));
};

const WIDTH_KEY = "cpse.merchant.receiptWidth";
const savedWidth = (): 58 | 80 => {
  try {
    return window.localStorage.getItem(WIDTH_KEY) === "80" ? 80 : 58;
  } catch {
    return 58;
  }
};

export function Receipt({ sale, store }: { sale: Sale; store: Store }) {
  const address = store.address
    ? [store.address.line1, store.address.line2, store.address.city].filter(Boolean).join(", ")
    : "";
  const methods = [...new Set(standingPayments(sale).map((p) => p.paymentMethod))];
  return (
    <div className="receipt">
      <div className="receipt__centre">
        <strong className="receipt__shop">{store.name}</strong>
        {address && <div>{address}</div>}
        {store.phone && <div>Ph: {store.phone}</div>}
      </div>
      <div className="receipt__rule receipt__centre">
        <strong>{sale.payment.status === "paid" ? "PAID RECEIPT" : "BILL"}</strong>
      </div>
      <div className="receipt__row receipt__rule">
        <span>{sale.invoiceNumber}</span>
        <span>Counter</span>
      </div>
      <div>
        {new Date(sale.createdAt).toLocaleString("en-IN", {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: store.timezone,
        })}
      </div>
      {(sale.customerName || sale.customerPhone) && (
        <div>Customer: {[sale.customerName, sale.customerPhone].filter(Boolean).join(" · ")}</div>
      )}
      <table className="receipt__items receipt__rule">
        <thead>
          <tr>
            <th>Item</th>
            <th>Qty</th>
            <th>Price</th>
          </tr>
        </thead>
        <tbody>
          {(sale.items ?? []).map((item) => (
            <tr key={item.id}>
              <td>
                {item.productName}
                {item.variantName ? ` (${item.variantName})` : ""}
                <div>
                  {item.quantity} x {formatPaise(item.unitPricePaise)} each
                </div>
              </td>
              <td>{item.quantity}</td>
              <td>{formatPaise(item.unitPricePaise * item.quantity)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="receipt__row receipt__rule">
        <span>Subtotal</span>
        <span>{formatPaise(sale.totals.subtotalPaise)}</span>
      </div>
      {sale.totals.taxPaise > 0 && (
        <div className="receipt__row">
          <span>GST</span>
          <span>{formatPaise(sale.totals.taxPaise)}</span>
        </div>
      )}
      {sale.totals.discountPaise > 0 && (
        <div className="receipt__row">
          <span>Discount</span>
          <span>−{formatPaise(sale.totals.discountPaise)}</span>
        </div>
      )}
      <div className="receipt__row receipt__total">
        <span>TOTAL</span>
        <span>{formatPaise(sale.totals.totalPaise)}</span>
      </div>
      <div className="receipt__row receipt__rule">
        <span>Payment</span>
        <span>
          {methods.map((m) => METHOD_LABELS[m]).join(", ") ||
            (sale.payment.paidPaise > 0 ? METHOD_LABELS[sale.paymentMethod] : "—")}
        </span>
      </div>
      <div className="receipt__row">
        <span>Payment status</span>
        <span>{STATUS_LABELS[sale.payment.status]}</span>
      </div>
      <div className="receipt__row">
        <span>Amount paid</span>
        <span>{formatPaise(sale.payment.paidPaise)}</span>
      </div>
      {sale.payment.balancePaise > 0 && (
        <div className="receipt__row">
          <strong>Balance to pay</strong>
          <strong>{formatPaise(sale.payment.balancePaise)}</strong>
        </div>
      )}
      <div className="receipt__centre receipt__rule">
        {store.isPublished && (
          <>
            <QRCodeSVG
              value={storeLink(store.slug)}
              size={112}
              marginSize={2}
              title={`${store.name} on CPSE`}
            />
            <div>Scan to shop with us online</div>
          </>
        )}
        <div>Thank you!</div>
      </div>
    </div>
  );
}

/** Print button, paper size, and the copy that goes to the printer. */
export function PrintReceipt({ sale, store }: { sale: Sale; store: Store }) {
  const [width, setWidth] = useState(savedWidth);
  const choose = (value: 58 | 80) => {
    setWidth(value);
    try {
      window.localStorage.setItem(WIDTH_KEY, String(value));
    } catch {
      /* not remembered; fine */
    }
  };
  return (
    <>
      <div className="receipt-actions">
        <button type="button" className="btn btn-primary" onClick={() => window.print()}>
          Print receipt
        </button>
        <select
          className="input-field select-field"
          aria-label="Paper width"
          value={width}
          onChange={(e) => choose(e.target.value === "80" ? 80 : 58)}
        >
          <option value={58}>58 mm paper</option>
          <option value={80}>80 mm paper</option>
        </select>
      </div>
      {createPortal(
        <div className="receipt-print" style={{ width: `${width - 8}mm` }} aria-hidden="true">
          <style>{`@media print { @page { size: ${width}mm auto; margin: 0 4mm; } body > *:not(.receipt-print) { display: none !important; } }`}</style>
          <Receipt sale={sale} store={store} />
        </div>,
        document.body,
      )}
    </>
  );
}
