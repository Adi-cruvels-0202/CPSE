import { useState } from "react";
import { Modal } from "../../components/common/ui";
import { formatPaise } from "../../lib/money";

export interface Sellable {
  variantId: string;
  productName: string;
  variantName: string | null;
  sku: string | null;
  barcode: string | null;
  categoryId: string | null;
  imageUrl: string | null;
  pricePaise: number;
  taxPercent: number;
  /** null = not counted, never runs out. */
  available: number | null;
}

const matches = (item: Sellable, term: string) =>
  `${item.productName} ${item.variantName ?? ""} ${item.sku ?? ""} ${item.barcode ?? ""}`
    .toLowerCase()
    .includes(term.trim().toLowerCase());

export const searchSellables = (items: Sellable[], term: string) =>
  term.trim() ? items.filter((item) => matches(item, term)) : [];

interface RowsProps {
  items: Sellable[];
  /** How many of this item are in the bill already. */
  inBill: (variantId: string) => number;
  onAdd: (item: Sellable) => void;
}

/** Products as rows: name, price, what is left after this bill, and one tap to add. */
export function SellableRows({ items, inBill, onAdd }: RowsProps) {
  return (
    <ul className="till-rows">
      {items.map((item) => {
        const taken = inBill(item.variantId);
        const left = item.available === null ? null : Math.max(item.available - taken, 0);
        return (
          <li key={item.variantId}>
            <button
              type="button"
              className="till-row"
              onClick={() => onAdd(item)}
              disabled={left === 0}
            >
              <span className="till-row__name">
                {item.productName}
                {item.variantName ? ` (${item.variantName})` : ""}
                {taken > 0 && <span className="till-row__taken">{taken} in bill</span>}
              </span>
              {left !== null && (
                <span className={`badge ${left === 0 ? "badge-danger" : "badge-success"}`}>
                  {left === 0 ? "None left" : `${left} left`}
                </span>
              )}
              <span className="till-row__price">{formatPaise(item.pricePaise)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The shop's catalogue, opened from the till when the merchant wants to look through it. */
export function CataloguePicker({
  items,
  categories,
  inBill,
  onAdd,
  onClose,
}: RowsProps & { categories: { id: string; name: string }[]; onClose: () => void }) {
  const [term, setTerm] = useState("");
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const shown = items.filter(
    (item) =>
      (!categoryId || item.categoryId === categoryId) && (!term.trim() || matches(item, term)),
  );
  const chip = (id: string | null, name: string) => (
    <button
      key={id ?? "all"}
      type="button"
      className={`sale-category-chip ${categoryId === id ? "active" : ""}`}
      aria-pressed={categoryId === id}
      onClick={() => setCategoryId(id)}
    >
      {name}
    </button>
  );
  return (
    <Modal
      title="Products"
      size="lg"
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose}>
          Back to bill
        </button>
      }
    >
      <div className="stack">
        <input
          className="input-field"
          aria-label="Search the catalogue"
          placeholder="Search your products"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
        />
        {categories.length > 0 && (
          <div className="sale-categories">
            {chip(null, "All items")}
            {categories.map((c) => chip(c.id, c.name))}
          </div>
        )}
        {shown.length === 0 ? (
          <p>No products found.</p>
        ) : (
          <SellableRows items={shown} inBill={inBill} onAdd={onAdd} />
        )}
      </div>
    </Modal>
  );
}
