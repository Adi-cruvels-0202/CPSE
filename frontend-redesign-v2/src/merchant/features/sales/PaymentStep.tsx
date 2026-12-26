import { useState, type FormEvent } from "react";
import { Modal } from "../../components/common/ui";
import type { PaidBy } from "../../api/types";
import { formatPaise, rupeesToPaise } from "../../lib/money";
import { METHOD_LABELS } from "./Receipt";

export interface PaymentDetails {
  paymentMethod: PaidBy;
  customerName: string | null;
  customerPhone: string | null;
  /** Left out when the whole bill is paid: the server knows its own total. */
  paidPaise?: number;
}

export const METHODS: PaidBy[] = ["cash", "upi", "card", "other"];

/** Which way the customer pays, as buttons. */
export function MethodPicker({
  value,
  onChange,
}: {
  value: PaidBy;
  onChange: (method: PaidBy) => void;
}) {
  return (
    <div className="pay-choices" role="group" aria-label="Payment method">
      {METHODS.map((method) => (
        <button
          key={method}
          type="button"
          className={`btn ${value === method ? "btn-primary" : "btn-secondary"}`}
          aria-pressed={value === method}
          onClick={() => onChange(method)}
        >
          {METHOD_LABELS[method]}
        </button>
      ))}
    </div>
  );
}

/** After the bill: how the customer pays, who they are, and how much was received. */
export function PaymentStep({
  totalPaise,
  busy,
  onBack,
  onComplete,
}: {
  totalPaise: number;
  busy: boolean;
  onBack: () => void;
  onComplete: (details: PaymentDetails) => void;
}) {
  const [method, setMethod] = useState<PaidBy>("cash");
  const [full, setFull] = useState(true);
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [received, setReceived] = useState("");

  const receivedPaise = rupeesToPaise(received);
  const badAmount = Number.isNaN(receivedPaise);
  const amount = badAmount ? 0 : (receivedPaise ?? 0);
  const cleanPhone = phone.replace(/[\s-]/g, "");
  const badPhone = cleanPhone !== "" && !/^\+?[0-9]{7,15}$/.test(cleanPhone);

  let problem: string | null = null;
  if (badAmount) problem = "Enter the amount in rupees, like 100 or 99.50.";
  else if (badPhone) problem = "Enter a valid mobile number.";
  else if (full && receivedPaise !== null && amount < totalPaise)
    problem = "That is less than the bill. Choose Part payment to keep the balance.";
  else if (full && method !== "cash" && amount > totalPaise)
    problem = "That is more than the bill. Change is only given for cash.";
  else if (!full && received.trim() === "") problem = "Enter how much the customer paid now.";
  else if (!full && amount >= totalPaise)
    problem = "That covers the whole bill. Choose Full payment.";
  else if (!full && !cleanPhone)
    problem = "Enter the mobile number, so you know who owes the balance.";
  const change = full && method === "cash" && receivedPaise !== null ? amount - totalPaise : 0;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (problem || busy) return;
    onComplete({
      paymentMethod: method,
      customerName: name.trim() || null,
      customerPhone: cleanPhone || null,
      ...(full ? {} : { paidPaise: amount }),
    });
  };

  return (
    <Modal
      title="Payment"
      onClose={onBack}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onBack} disabled={busy}>
            Back to bill
          </button>
          <button
            type="submit"
            form="payment-step"
            className="btn btn-primary"
            disabled={busy || !!problem}
          >
            {busy ? "Saving…" : "Complete sale"}
          </button>
        </>
      }
    >
      <form id="payment-step" className="stack" onSubmit={submit}>
        <div className="cart-total-row">
          <span className="cart-total-label">To pay</span>
          <span className="cart-total-val">{formatPaise(totalPaise)}</span>
        </div>
        <MethodPicker value={method} onChange={setMethod} />
        <div className="pay-choices" role="group" aria-label="How much">
          <button
            type="button"
            className={`btn ${full ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={full}
            onClick={() => setFull(true)}
          >
            Full payment
          </button>
          <button
            type="button"
            className={`btn ${full ? "btn-secondary" : "btn-primary"}`}
            aria-pressed={!full}
            onClick={() => setFull(false)}
          >
            Part payment
          </button>
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="pay-received">
            Amount received (₹){full ? " — leave empty if exact" : ""}
          </label>
          <input
            id="pay-received"
            className="input-field"
            inputMode="decimal"
            value={received}
            onChange={(e) => setReceived(e.target.value)}
          />
        </div>
        {change > 0 && (
          <p role="status">
            Give back <strong>{formatPaise(change)}</strong>
          </p>
        )}
        {!full && !badAmount && amount < totalPaise && received.trim() !== "" && (
          <p role="status">
            Balance to pay later: <strong>{formatPaise(totalPaise - amount)}</strong>
          </p>
        )}
        <div className="input-wrapper">
          <label className="input-label" htmlFor="pay-phone">
            Customer’s mobile number{full ? " (optional)" : ""}
          </label>
          <input
            id="pay-phone"
            type="tel"
            className="input-field"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="pay-name">
            Customer’s name (optional)
          </label>
          <input
            id="pay-name"
            className="input-field"
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        {problem && (
          <p className="input-helper" role="alert">
            {problem}
          </p>
        )}
      </form>
    </Modal>
  );
}
