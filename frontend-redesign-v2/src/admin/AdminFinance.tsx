import { useState, type FormEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { errorMessage } from "@/merchant/api/client";
import { useToast } from "@/merchant/hooks/useToast";
import { formatPaise } from "@/merchant/lib/money";
import { EmptyState, ErrorState, PageHeader, Spinner } from "@/merchant/components/common/ui";
import { IconTag } from "@/merchant/components/icons/Icons";
import { adminApi, type FinanceQuery, type FinanceReport } from "./adminApi";
import { ShopCampaignBalances } from "./ShopCampaignBalances";

/**
 * Admin → Finance (spec §4.3): where the money went in a date range — who
 * funded discounts, what to settle with each shop, vouchers, rider pay against
 * payouts, delivery fees against costs, and payments against refunds.
 * Read-only: nothing here books or settles anything.
 */

const indiaDay = (offsetDays = 0) =>
  new Date(Date.now() + 330 * 60_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
const money = (paise: number) => formatPaise(paise);
/** Signed amount with the direction in words, so a minus sign is never the only clue. */
const signed = (paise: number, positive: string, negative: string) =>
  paise === 0 ? money(0) : `${money(Math.abs(paise))} ${paise > 0 ? positive : negative}`;

const EARNING_LABELS: Record<string, string> = {
  delivery: "Deliveries",
  cancellation: "Cancellations",
  peak_bonus: "Peak bonuses",
  target_bonus: "Target bonuses",
  adjustment: "Corrections",
};
const METHOD_LABELS: Record<string, string> = {
  provider: "To card / UPI",
  khata_credit: "Khata credit",
  cash: "Cash",
};

const Tile = ({ label, value, note }: { label: string; value: string; note?: string }) => (
  <div className="metric-tile">
    <div className="metric__label">{label}</div>
    <div className="metric__value">{value}</div>
    {note && <div className="tiny">{note}</div>}
  </div>
);

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="card stack">
      <h2 className="admin-section-title">{title}</h2>
      {children}
      {note && (
        <p className="tiny" style={{ margin: 0 }}>
          {note}
        </p>
      )}
    </section>
  );
}

/** Label/amount pairs as a two-column table (screen readers get real rows). */
function Lines({ caption, rows }: { caption: string; rows: [string, string][] }) {
  return (
    <div className="table-container">
      <table className="table">
        <caption className="sr-only">{caption}</caption>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label}>
              <th scope="row" style={{ fontWeight: 400 }}>
                {label}
              </th>
              <td className="numeric">{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function FinancePage({ canRecord = false }: { canRecord?: boolean }) {
  const { showToast } = useToast();
  const [draft, setDraft] = useState<FinanceQuery>({ from: indiaDay(-29), to: indiaDay(0) });
  const [query, setQuery] = useState<FinanceQuery>(draft);
  const [downloading, setDownloading] = useState(false);
  const report = useQuery({
    queryKey: ["admin-finance", query],
    queryFn: () => adminApi.finance(query),
  });
  const set = (key: keyof FinanceQuery) => (e: { target: { value: string } }) =>
    setDraft({ ...draft, [key]: e.target.value });

  const exportCsv = async () => {
    setDownloading(true);
    try {
      const { blob, filename, truncated } = await adminApi.exportFinanceShops(query);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename ?? "cpse-finance-shops.csv";
      a.click();
      URL.revokeObjectURL(url);
      showToast(
        truncated
          ? "Downloaded, but some figures were cut short. Choose fewer days."
          : "Shop statement downloaded.",
        truncated ? "error" : "success",
      );
    } catch (e) {
      showToast(errorMessage(e), "error");
    } finally {
      setDownloading(false);
    }
  };

  const f = report.data?.finance;
  return (
    <div className="stack">
      <PageHeader
        title="Finance"
        subtitle="Where the money went: who paid for discounts, what to settle with shops, riders, delivery and payments."
      />
      <form
        className="card filters-bar"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setQuery(draft);
        }}
      >
        <div className="input-wrapper">
          <label className="input-label" htmlFor="fin-from">
            From
          </label>
          <input
            id="fin-from"
            className="input-field"
            type="date"
            value={draft.from}
            max={draft.to}
            onChange={set("from")}
            required
          />
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="fin-to">
            To
          </label>
          <input
            id="fin-to"
            className="input-field"
            type="date"
            value={draft.to}
            min={draft.from}
            onChange={set("to")}
            required
          />
        </div>
        <button type="submit" className="btn btn-primary">
          Show
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={exportCsv}
          disabled={downloading || !f || f.shops.length === 0}
        >
          {downloading ? "Preparing…" : "Download discount funding"}
        </button>
      </form>
      <p className="tiny">
        India dates, up to 92 days. Read-only, and not a settlement statement: only what shops owe
        for their own campaigns is collected here (below), and paying riders happens in Riders.
      </p>

      {report.isLoading ? (
        <Spinner large />
      ) : report.error ? (
        <ErrorState error={report.error} onRetry={() => report.refetch()} />
      ) : (
        f && <Figures f={f} />
      )}
      <ShopCampaignBalances canRecord={canRecord} />
    </div>
  );
}

function Figures({ f }: { f: FinanceReport }) {
  const d = f.discounts;
  const v = f.vouchers;
  const p = f.payments;
  return (
    <>
      {f.truncated && (
        <p className="tiny" role="alert">
          Some figures cover only the first 20,000 records in this range. Choose fewer days.
        </p>
      )}
      <div className="metric-grid">
        <Tile
          label="Collected online"
          value={money(p.online.amountPaise)}
          note={`${p.online.count} payments`}
        />
        <Tile
          label="Refunded"
          value={money(p.refunded.amountPaise)}
          note={p.refundsOpenNow.count ? `${p.refundsOpenNow.count} open now` : undefined}
        />
        <Tile label="Discounts CPSE paid for" value={money(d.cpseFundedPaise)} />
        <Tile label="Discounts shops paid for" value={money(d.shopFundedPaise)} />
        <Tile
          label="Rider pay unpaid now"
          value={money(f.riders.unpaidNowPaise)}
          note={`${f.riders.ridersOwed} riders`}
        />
        <Tile
          label="Delivery fees after costs"
          value={signed(f.delivery.marginPaise, "kept", "short")}
        />
      </div>

      <Section
        title="Who paid for discounts"
        note="Coin discounts count by when the order was placed, at current amounts: coins given back for unpacked items are off, and called-off orders are left out, so a past range can change. Campaign coins are as granted, less coins taken back; CPSE's are coins issued, a cost only once spent."
      >
        <Lines
          caption="Discounts by who paid"
          rows={[
            [
              `CPSE coins used (${d.coins.coins} coins, ${d.coins.orders} orders)`,
              money(d.coins.discountPaise),
            ],
            ["· paid by CPSE", money(d.coins.cpsePaise)],
            ["· paid by shops", money(d.coins.shopPaise)],
            [`CPSE coupons (${d.cpseCoupons.uses} uses)`, money(d.cpseCoupons.discountPaise)],
            [
              "· free delivery when the shop delivered",
              money(d.cpseCoupons.shopDeliveryWaivedPaise),
            ],
            [
              "· free delivery on CPSE deliveries (in delivery figures)",
              money(d.cpseCoupons.cpseDeliveryWaivedPaise),
            ],
            [
              `Shops' own coin campaigns (${d.campaignCoins.shops.coins - d.campaignCoins.shops.coinsTakenBack} coins kept)`,
              money(d.campaignCoins.shops.valuePaise),
            ],
            [
              `Coins issued by CPSE campaigns (${d.campaignCoins.cpse.coins - d.campaignCoins.cpse.coinsTakenBack} kept, not yet a cost)`,
              money(d.campaignCoins.cpse.valuePaise),
            ],
            ...(d.coins.reversedOrders
              ? [
                  [`Orders called off after using coins`, String(d.coins.reversedOrders)] as [
                    string,
                    string,
                  ],
                ]
              : []),
          ]}
        />
      </Section>

      <Section
        title="Discount funding by shop"
        note="Not a full settlement: online takings, cash and khata are not in it. CPSE's side is its share of coin discounts and CPSE coupons used at the shop; the shop's side is coins its own campaigns gave. Largest amounts first."
      >
        {f.shops.length === 0 ? (
          <EmptyState
            icon={<IconTag size={32} />}
            title="No discount funding in this range"
            description="No coin discounts, CPSE coupons or shop campaigns."
          />
        ) : (
          <div className="table-container table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Shop</th>
                  <th className="numeric">Orders with coins</th>
                  <th className="numeric">CPSE coin share</th>
                  <th className="numeric">Shop coin share</th>
                  <th className="numeric">CPSE coupons</th>
                  <th className="numeric">Shop campaign coins</th>
                  <th className="numeric">Net</th>
                </tr>
              </thead>
              <tbody>
                {f.shops.map((s) => (
                  <tr key={s.storeId}>
                    <td>{s.storeName}</td>
                    <td className="numeric">{s.orders}</td>
                    <td className="numeric">{money(s.cpseCoinPaise)}</td>
                    <td className="numeric">{money(s.shopCoinPaise)}</td>
                    <td className="numeric">{money(s.cpseCouponPaise)}</td>
                    <td className="numeric">{money(s.shopCampaignPaise)}</td>
                    <td className="numeric">
                      <strong>
                        {signed(s.netDiscountFundingPaise, "funded by CPSE", "funded by the shop")}
                      </strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <div className="admin-finance-grid">
        <Section
          title="Rider pay"
          note="Unpaid now is what each rider is owed today, whatever the date."
        >
          <Lines
            caption="Rider pay against payouts"
            rows={[
              ["Earned in this range", money(f.riders.earnedPaise)],
              ...Object.entries(f.riders.byKind).map(
                ([k, paise]) => [`· ${EARNING_LABELS[k] ?? k}`, money(paise)] as [string, string],
              ),
              [`Paid out (${f.riders.payouts} payouts)`, money(f.riders.paidOutPaise)],
              [`Unpaid now (${f.riders.ridersOwed} riders)`, money(f.riders.unpaidNowPaise)],
              ...(f.riders.ridersBelowZero.count
                ? [
                    [
                      `Riders below zero after corrections (${f.riders.ridersBelowZero.count})`,
                      money(f.riders.ridersBelowZero.amountPaise),
                    ] as [string, string],
                  ]
                : []),
            ]}
          />
        </Section>

        <Section
          title="Delivery fees and costs"
          note="Same rules as Delivery → Reports. Partner cost is the quoted price; partners' invoices are not stored yet."
        >
          <Lines
            caption="Delivery fees against costs"
            rows={[
              ["Customers paid for delivery", money(f.delivery.customerFeePaise)],
              ["Partner cost (delivered trips)", money(f.delivery.partnerCostPaise)],
              ["CPSE rider pay for these deliveries", money(f.delivery.riderPayPaise)],
              ["Left after costs", signed(f.delivery.marginPaise, "kept", "short")],
              [
                "Partner cost at risk (failed or cancelled trips)",
                money(f.delivery.partnerCostAtRiskPaise),
              ],
            ]}
          />
        </Section>

        <Section
          title="Brand vouchers"
          note={
            v.providerCostKnown
              ? undefined
              : "What the voucher provider charges CPSE is not stored yet, so the margin can't be shown."
          }
        >
          <Lines
            caption="Vouchers"
            rows={[
              [`Issued (${v.issued.count})`, `${money(v.issued.faceValuePaise)} face value`],
              ["· coins customers spent on them", money(v.issued.coinValuePaise)],
              [`Failed, coins returned (${v.failed.count})`, money(v.failed.faceValuePaise)],
              ...(v.issuing.count
                ? [
                    [
                      `Still being issued (${v.issuing.count})`,
                      money(v.issuing.faceValuePaise),
                    ] as [string, string],
                  ]
                : []),
            ]}
          />
        </Section>

        <Section
          title="Payments and refunds"
          note="Online: through the payment provider, a combined checkout once (test provider until a real gateway is connected). Cash and khata stay with the shop. Refunds count when they completed or failed."
        >
          <Lines
            caption="Payments and refunds"
            rows={[
              [`Collected online (${p.online.count})`, money(p.online.amountPaise)],
              [`Cash at the counter or door (${p.cash.count})`, money(p.cash.amountPaise)],
              [`Khata credit given (${p.khata.count})`, money(p.khata.amountPaise)],
              [`Refunded (${p.refunded.count})`, money(p.refunded.amountPaise)],
              ...Object.entries(p.refunded.byMethod).map(
                ([m, paise]) => [`· ${METHOD_LABELS[m] ?? m}`, money(paise)] as [string, string],
              ),
              [`Refunds open now (${p.refundsOpenNow.count})`, money(p.refundsOpenNow.amountPaise)],
              [
                `Refunds that failed (${p.refundsFailed.count})`,
                money(p.refundsFailed.amountPaise),
              ],
            ]}
          />
        </Section>
      </div>
    </>
  );
}
