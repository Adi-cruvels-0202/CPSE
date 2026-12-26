import { useState, type FormEvent } from "react";
import { Modal } from "../../components/common/ui";
import { rupeesToPaise } from "../../lib/money";

const MAX_PRICE_PAISE = 100_000_00;

/** An item with no barcode and no product: its name and price, for this bill only. */
export function TypedItemModal({
  initialName,
  onClose,
  onAdd,
}: {
  initialName: string;
  onClose: () => void;
  onAdd: (item: { name: string; pricePaise: number; quantity: number }) => void;
}) {
  const [name, setName] = useState(initialName);
  const [price, setPrice] = useState("");
  const [quantity, setQuantity] = useState("1");
  const pricePaise = rupeesToPaise(price);
  const count = /^\d{1,5}$/.test(quantity.trim()) ? Number(quantity) : 0;
  const ok =
    name.trim() !== "" &&
    pricePaise !== null &&
    pricePaise > 0 &&
    pricePaise <= MAX_PRICE_PAISE &&
    count >= 1 &&
    count <= 10_000;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ok) onAdd({ name: name.trim(), pricePaise: pricePaise!, quantity: count });
  };
  return (
    <Modal
      title="Type an item"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="typed-item" className="btn btn-primary" disabled={!ok}>
            Add to bill
          </button>
        </>
      }
    >
      <form id="typed-item" className="stack" onSubmit={submit}>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="typed-name">
            Item name
          </label>
          <input
            id="typed-name"
            className="input-field"
            maxLength={120}
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="typed-price">
            Price of one (₹, tax included)
          </label>
          <input
            id="typed-price"
            className="input-field"
            inputMode="decimal"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="typed-quantity">
            Quantity
          </label>
          <input
            id="typed-quantity"
            className="input-field"
            inputMode="numeric"
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
          />
        </div>
        <p className="input-helper">
          For this bill only. It is not saved to your products and no stock changes.
        </p>
      </form>
    </Modal>
  );
}
