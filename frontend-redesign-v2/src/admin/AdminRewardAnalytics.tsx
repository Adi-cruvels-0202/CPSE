import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";

import { EmptyState, ErrorState, Spinner } from "@/merchant/components/common/ui";
import { IconTrendingUp } from "@/merchant/components/icons/Icons";
import { formatPaise } from "@/merchant/lib/money";
import { adminApi, type RewardAnalytics, type RewardAnalyticsPlace } from "./adminApi";

const indiaDay = (offsetDays = 0) =>
  new Date(Date.now() + 330 * 60_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
const count = (n: number) => n.toLocaleString("en-IN");
const title = (city: string) => city.replace(/\b\p{L}/gu, (c) => c.toUpperCase());

const Tile = ({ label, value, hint }: { label: string; value: string; hint?: string }) => (
  <div className="metric-tile">
    <div className="metric__label">{label}</div>
    <div className="metric__value">{value}</div>
    {hint && <div className="tiny">{hint}</div>}
  </div>
);

/** A share of a budget, as a bar that also reads as text. */
function Budget({ used, total, label }: { used: number; total: number; label: string }) {
  const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  return (
    <div className="budget-bar" role="img" aria-label={`${label}: ${pct}% of the budget used`}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

function PlaceTable({
  caption,
  first,
  rows,
  name,
  coinValuePaise,
}: {
  caption: string;
  first: string;
  rows: RewardAnalyticsPlace[];
  name: (key: string) => string;
  coinValuePaise: number;
}) {
  return (
    <section className="card stack">
      <h2 className="admin-section-title">{caption}</h2>
      {rows.length === 0 ? (
        <p className="tiny">Nothing in this period.</p>
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>{first}</th>
                <th className="numeric">Coins earned</th>
                <th className="numeric">Bonus coins</th>
                <th className="numeric">Campaign coins</th>
                <th className="numeric">Coins used</th>
                <th className="numeric">Coin discount</th>
                <th className="numeric">Orders using coins</th>
                <th className="numeric">Coupon uses</th>
                <th className="numeric">Coupon discount</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key || "none"}>
                  <td>{r.key ? name(r.key) : "Not set"}</td>
                  <td className="numeric">{count(r.earned)}</td>
                  <td className="numeric">{count(r.bonus)}</td>
                  <td className="numeric">{count(r.campaign)}</td>
                  <td className="numeric">{count(r.used)}</td>
                  <td className="numeric">{formatPaise(r.coinDiscountPaise)}</td>
                  <td className="numeric">{count(r.ordersWithCoins)}</td>
                  <td className="numeric">{count(r.couponUses)}</td>
                  <td className="numeric">
                    {formatPaise(r.couponDiscountPaise + r.couponWaivedDeliveryPaise)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Report({ r, shopTypes }: { r: RewardAnalytics; shopTypes: Record<string, string> }) {
  const t = r.totals;
  const given = t.earned + t.bonus + t.campaign;
  const usedAtShops = t.usedAtShops - t.returnedAtShops;
  const usedForVouchers = t.usedForVouchers - t.returnedForVouchers;
  const worth = (coins: number) => formatPaise(coins * r.coinValuePaise);
  const empty =
    given + usedAtShops + usedForVouchers + t.expired + t.couponUses === 0 &&
    r.coinCampaigns.length + r.couponCampaigns.length === 0;
  if (empty) {
    return (
      <EmptyState
        icon={<IconTrendingUp size={32} />}
        title="Nothing happened with rewards in these dates"
        description="Try a longer period."
      />
    );
  }
  return (
    <>
      <div className="metric-grid">
        <Tile
          label="Coins given"
          value={count(given)}
          hint={`${count(t.earned)} earned · ${count(t.bonus)} bonus · ${count(t.campaign)} campaign`}
        />
        <Tile
          label="Coins used at shops"
          value={count(usedAtShops)}
          hint={`${formatPaise(t.coinDiscountPaise)} off ${count(t.ordersWithCoins)} orders (CPSE ${formatPaise(t.coinDiscountPlatformPaise)} · shops ${formatPaise(t.coinDiscountMerchantPaise)})`}
        />
        <Tile
          label="Coins used for vouchers"
          value={count(usedForVouchers)}
          hint={`${formatPaise(t.voucherValuePaise)} of vouchers`}
        />
        <Tile
          label="Coins expired"
          value={count(t.expired)}
          hint={`${worth(t.expired)} at today's value`}
        />
        <Tile label="Taken back by refunds" value={count(t.reversed)} />
        <Tile
          label="Admin adjustments"
          value={`+${count(t.adjustedIn)} / −${count(t.adjustedOut)}`}
        />
        <Tile
          label="Coupon uses"
          value={count(t.couponUses)}
          hint={`${formatPaise(t.couponDiscountPaise + t.couponWaivedDeliveryPaise)} off${t.couponUsesReversed ? ` · ${count(t.couponUsesReversed)} given back` : ""}`}
        />
      </div>

      <section className="card stack">
        <h2 className="admin-section-title">Coin campaigns</h2>
        {r.coinCampaigns.length === 0 ? (
          <p className="tiny">No coin campaign ran in these dates.</p>
        ) : (
          <div className="table-container table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Campaign</th>
                  <th>Paid by</th>
                  <th className="numeric">Coins given</th>
                  <th className="numeric">Value when given</th>
                  <th className="numeric">Customers</th>
                  <th className="numeric">Orders</th>
                  <th>Budget (whole campaign)</th>
                </tr>
              </thead>
              <tbody>
                {r.coinCampaigns.map((c) => (
                  <tr key={c.id}>
                    <td>
                      {c.name}
                      {!c.isActive ? " (paused)" : !c.approved ? " (awaiting approval)" : ""}
                    </td>
                    <td>{c.fundedBy === "cpse" ? "CPSE" : (c.storeName ?? "Shop")}</td>
                    <td className="numeric">
                      {count(c.givenCoins)}
                      {c.takenBackCoins ? ` (−${count(c.takenBackCoins)} refunded)` : ""}
                    </td>
                    <td className="numeric">{formatPaise(c.givenValuePaise)}</td>
                    <td className="numeric">{count(c.customers)}</td>
                    <td className="numeric">{count(c.orders)}</td>
                    <td>
                      <Budget used={c.spentCoins} total={c.budgetCoins} label={c.name} />
                      <span className="tiny">
                        {count(c.spentCoins)} of {count(c.budgetCoins)} coins used ·{" "}
                        {count(c.leftCoins)} left
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card stack">
        <h2 className="admin-section-title">Coupon campaigns</h2>
        {r.couponCampaigns.length === 0 ? (
          <p className="tiny">No coupon campaign ran in these dates.</p>
        ) : (
          <div className="table-container table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Campaign</th>
                  <th>Paid by</th>
                  <th className="numeric">Uses</th>
                  <th className="numeric">Given</th>
                  <th>Budget (whole campaign)</th>
                </tr>
              </thead>
              <tbody>
                {r.couponCampaigns.map((c) => (
                  <tr key={c.id}>
                    <td>
                      {c.name}
                      {!c.isActive ? " (paused)" : ""}
                    </td>
                    <td>{c.fundedBy === "cpse" ? "CPSE" : (c.storeName ?? "Shop")}</td>
                    <td className="numeric">{count(c.uses)}</td>
                    <td className="numeric">{formatPaise(c.givenPaise)}</td>
                    <td>
                      <Budget used={c.spentPaise} total={c.budgetPaise} label={c.name} />
                      <span className="tiny">
                        {formatPaise(c.spentPaise)} of {formatPaise(c.budgetPaise)} used ·{" "}
                        {formatPaise(c.leftPaise)} left
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <PlaceTable
        caption="By city"
        first="City"
        rows={r.byCity}
        name={title}
        coinValuePaise={r.coinValuePaise}
      />
      <PlaceTable
        caption="By shop type"
        first="Shop type"
        rows={r.byShopType}
        name={(k) => shopTypes[k] ?? k}
        coinValuePaise={r.coinValuePaise}
      />

      <section className="card stack">
        <h2 className="admin-section-title">Coupons that gave the most</h2>
        {r.coupons.length === 0 ? (
          <p className="tiny">No coupon was used in these dates.</p>
        ) : (
          <div className="table-container table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Paid by</th>
                  <th className="numeric">Uses</th>
                  <th className="numeric">Discount</th>
                  <th className="numeric">Delivery waived</th>
                </tr>
              </thead>
              <tbody>
                {r.coupons.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <strong>{c.code}</strong> <span className="tiny">{c.title}</span>
                    </td>
                    <td>{c.fundedBy === "cpse" ? "CPSE" : (c.storeName ?? "Shop")}</td>
                    <td className="numeric">
                      {count(c.uses)}
                      {c.reversedUses ? ` (+${count(c.reversedUses)} given back)` : ""}
                    </td>
                    <td className="numeric">{formatPaise(c.discountPaise)}</td>
                    <td className="numeric">{formatPaise(c.waivedDeliveryPaise)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card stack">
        <h2 className="admin-section-title">By day</h2>
        <div className="table-container table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th className="numeric">Coins given</th>
                <th className="numeric">Coins used</th>
                <th className="numeric">Coins expired</th>
              </tr>
            </thead>
            <tbody>
              {r.byDay.map((d) => (
                <tr key={d.day}>
                  <td>{d.day}</td>
                  <td className="numeric">{count(d.given)}</td>
                  <td className="numeric">{count(d.used)}</td>
                  <td className="numeric">{count(d.expired)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

/** Admin → Rewards → Analytics: what coins, campaigns and coupons did in a period. */
export function RewardAnalyticsView({ shopTypes }: { shopTypes: Record<string, string> }) {
  const [draft, setDraft] = useState({ from: indiaDay(-29), to: indiaDay(0) });
  const [range, setRange] = useState(draft);
  const report = useQuery({
    queryKey: ["admin-reward-analytics", range.from, range.to],
    queryFn: () => adminApi.rewardAnalytics(range.from, range.to),
  });
  return (
    <div className="stack">
      <form
        className="card filters-bar"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setRange(draft);
        }}
      >
        <div className="input-wrapper">
          <label className="input-label" htmlFor="ra-from">
            From
          </label>
          <input
            id="ra-from"
            className="input-field"
            type="date"
            value={draft.from}
            max={draft.to}
            onChange={(e) => setDraft({ ...draft, from: e.target.value })}
            required
          />
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="ra-to">
            To
          </label>
          <input
            id="ra-to"
            className="input-field"
            type="date"
            value={draft.to}
            min={draft.from}
            onChange={(e) => setDraft({ ...draft, to: e.target.value })}
            required
          />
        </div>
        <button type="submit" className="btn btn-primary">
          Show
        </button>
      </form>
      <p className="tiny">
        India dates, up to 92 days. Coins count on the day they moved; a return can make a day's use
        negative. Money is what was really given: coin discounts on orders not called off, vouchers
        at face value, coupons still applied today. A city or shop type is the shop's; coins with no
        shop (referral bonuses, vouchers, expiry, adjustments) are only in the totals. Campaigns are
        those running or giving coins in these dates, with their whole budget. Customers are never
        named here.
      </p>
      {report.isLoading ? (
        <Spinner large />
      ) : report.error ? (
        <ErrorState error={report.error} onRetry={() => report.refetch()} />
      ) : report.data ? (
        <Report r={report.data} shopTypes={shopTypes} />
      ) : null}
    </div>
  );
}
