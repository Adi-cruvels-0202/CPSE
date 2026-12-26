import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { cn } from "@/lib/utils";
import { errorMessage } from "@/merchant/api/client";
import { automationApi } from "@/merchant/api/ops";
import { formatPaise } from "@/merchant/lib/money";

/**
 * The shop's takings for a chosen day or period. It asks again every 30
 * seconds, so a sale made on the billing phone shows on this one.
 */
const back = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

const RANGES = [
  { label: "Today", from: 0, to: 0 },
  { label: "Yesterday", from: 1, to: 1 },
  { label: "Last 7 days", from: 6, to: 0 },
  { label: "Last 30 days", from: 29, to: 0 },
];

/** `today` is the shop's own date, from the server. */
export function SalesSummary({ storeId, today }: { storeId: string; today: string }) {
  const [range, setRange] = useState(RANGES[0]);
  const from = back(today, range.from);
  const to = back(today, range.to);
  const query = useQuery({
    queryKey: ["analytics", storeId, from, to],
    queryFn: () => automationApi.analytics(storeId, { from, to }),
    refetchInterval: 30_000,
  });
  const a = query.data?.analytics;
  const received = a?.sales.counterReceived;
  return (
    <section className="surface mb-6 p-4 sm:p-5" aria-labelledby="sales-summary-h">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 id="sales-summary-h" className="text-lg font-bold">
          Sales
        </h2>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Period">
          {RANGES.map((r) => (
            <button
              key={r.label}
              type="button"
              aria-pressed={r === range}
              onClick={() => setRange(r)}
              className={cn(
                "min-h-9 rounded-full px-3 text-sm font-semibold",
                r === range
                  ? "bg-primary text-primary-foreground"
                  : "bg-sunk text-muted-foreground",
              )}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>
      {query.error ? (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(query.error)}
        </p>
      ) : !a ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Figure label="Total sales" value={formatPaise(a.sales.grossSalesPaise)} />
            <Figure label="Counter bills" value={String(a.sales.counterSales)} />
            <Figure label="Counter sales" value={formatPaise(a.sales.counterSalesPaise)} />
            <Figure label="Online sales" value={formatPaise(a.sales.ordersRevenuePaise)} />
            {received && <Figure label="Cash received" value={formatPaise(received.cashPaise)} />}
            {received && <Figure label="UPI received" value={formatPaise(received.upiPaise)} />}
            {received && received.cardPaise + received.otherPaise !== 0 && (
              <Figure
                label="Card and other"
                value={formatPaise(received.cardPaise + received.otherPaise)}
              />
            )}
            {a.sales.counterDuePaise > 0 && (
              <Figure label="Still to collect" value={formatPaise(a.sales.counterDuePaise)} />
            )}
          </dl>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Top
              title="Selling the most"
              rows={a.products.bestSellers.slice(0, 5).map((p) => ({
                key: p.productId,
                name: p.name,
                value: `${p.units} sold`,
              }))}
            />
            <Top
              title="Top categories"
              rows={(a.products.categories ?? []).slice(0, 5).map((c) => ({
                key: c.categoryId ?? "other",
                name: c.name,
                value: formatPaise(c.revenuePaise),
              }))}
            />
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            Cash and UPI are counter payments, on the day they were received. Online orders count
            once completed.
          </p>
        </>
      )}
    </section>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground sm:text-sm">{label}</dt>
      <dd className="numeric mt-1 truncate text-xl font-extrabold">{value}</dd>
    </div>
  );
}

function Top({
  title,
  rows,
}: {
  title: string;
  rows: { key: string; name: string; value: string }[];
}) {
  return (
    <div>
      <h3 className="text-sm font-bold">{title}</h3>
      {rows.length === 0 ? (
        <p className="mt-1 text-sm text-muted-foreground">Nothing sold in this period.</p>
      ) : (
        <ol className="mt-1 divide-y divide-dashed">
          {rows.map((row) => (
            <li key={row.key} className="flex justify-between gap-3 py-1.5 text-sm">
              <span className="min-w-0 truncate">{row.name}</span>
              <span className="numeric shrink-0 font-semibold">{row.value}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
