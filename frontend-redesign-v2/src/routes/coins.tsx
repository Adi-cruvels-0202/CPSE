import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Coins } from "lucide-react";
import { cn } from "@/lib/utils";
import { endpoints } from "@/lib/cpse/endpoints";
import { formatPaise } from "@/lib/cpse/money";
import { RequireAuth } from "@/customer/RequireAuth";
import { cpse } from "@/customer/hooks";
import { EmptyState, ErrorState, PageTitle, Skel } from "@/components/cpse/States";

/**
 * CPSE coins (platform rewards, migration 0050): one wallet across every
 * shop. Same content as the original app's /coins, in the V2 design.
 */
export const Route = createFileRoute("/coins")({
  head: () => ({
    meta: [
      { title: "CPSE coins — CPSE" },
      { name: "description", content: "Coins you earn on orders at any shop on CPSE." },
      { property: "og:title", content: "CPSE coins — CPSE" },
      { property: "og:description", content: "Your coin wallet and history." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: () => (
    <RequireAuth>
      <CoinsPage />
    </RequireAuth>
  ),
});

const PAGE = 20;
const dateOnly = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

function earnLines(p: any): string[] {
  const lines: string[] = [];
  if (p.earnCoinsPer100 > 0) lines.push(`${p.earnCoinsPer100} coins for every ₹100 you spend`);
  if (p.firstOrderBonus > 0) lines.push(`${p.firstOrderBonus} bonus coins on your first order`);
  if (p.milestoneOrders && p.milestoneBonus > 0) lines.push(`${p.milestoneBonus} bonus coins on your ${p.milestoneOrders}th order`);
  return lines;
}

function CoinsPage() {
  const [page, setPage] = useState(1);
  const query = useQuery({ queryKey: ["rewards"], queryFn: cpse<{ wallet: any; programme: any }>(() => endpoints.rewards.mine()) });
  const history = useQuery({
    queryKey: ["rewards-ledger", page],
    queryFn: () => endpoints.rewards.ledger({ page, limit: PAGE }),
  });

  if (query.isLoading) return <div className="mx-auto max-w-3xl"><Skel className="h-48 rounded-2xl" /></div>;
  if (query.error || !query.data) return <div className="mx-auto max-w-3xl"><ErrorState error={query.error} onRetry={() => query.refetch()} /></div>;

  const { wallet, programme } = query.data;
  const entries: any[] = (history.data as any)?.data?.entries ?? [];
  const totalPages: number = (history.data as any)?.meta?.totalPages ?? 1;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageTitle eyebrow="Rewards" title="CPSE coins" body="Earned on orders at any shop on CPSE. Separate from each shop's own points." />

      <section aria-label="Your coins" className="rounded-3xl bg-ink p-6 text-ink-foreground">
        <p className="text-sm text-ink-muted">Coins you can use</p>
        <p className="numeric font-display text-4xl font-extrabold">{wallet.available}</p>
        <p className="text-sm text-ink-muted">worth {formatPaise(wallet.availableValuePaise)}</p>
        <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[["Pending", wallet.pending], ["Earned in total", wallet.lifetimeEarned], ["Used", wallet.lifetimeRedeemed], ["Expired", wallet.lifetimeExpired]].map(([label, value]) => (
            <div key={label as string}>
              <dt className="text-xs text-ink-muted">{label}</dt>
              <dd className="numeric text-lg font-bold">{value as number}</dd>
            </div>
          ))}
        </dl>
      </section>

      {wallet.pending > 0 && programme.pendingDays > 0 ? (
        <p className="text-sm text-muted-foreground">Pending coins become usable {programme.pendingDays} days after the order is completed.</p>
      ) : null}
      {wallet.expiringSoon ? (
        <p role="status" className="rounded-lg bg-warning-soft px-3 py-2 text-sm">{wallet.expiringSoon.coins} coins expire on {dateOnly(wallet.expiringSoon.on)}.</p>
      ) : null}
      {wallet.redemptionSuspended ? (
        <p role="status" className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">
          Using coins is paused on your account. You still earn them. Contact CPSE support if you think this is a mistake.
        </p>
      ) : null}
      {wallet.available < 0 ? (
        <p className="text-sm text-muted-foreground">Your balance is below zero because coins you had used were taken back after a refund. New coins bring it back up.</p>
      ) : null}

      <section aria-labelledby="coins-how" className="surface p-5">
        <h2 id="coins-how" className="mb-3 text-lg font-bold">How you earn</h2>
        {!programme.isActive ? (
          <p className="text-sm text-muted-foreground">CPSE coins are not being given out right now. Coins you already have are kept.</p>
        ) : (
          <ul className="list-disc space-y-1.5 pl-5 text-sm">
            {earnLines(programme).map((line) => <li key={line}>{line}</li>)}
            <li>Coins are added when an order is completed; cancelled orders don't earn.</li>
            {programme.minOrderPaiseToEarn > 0 ? <li>On orders of {formatPaise(programme.minOrderPaiseToEarn)} or more.</li> : null}
            {programme.expiryDays ? <li>Coins expire {programme.expiryDays} days after they become usable.</li> : null}
            <li>100 coins are worth {formatPaise(programme.coinValuePaise * 100)}. Use them at checkout to pay for part of an order, at any shop that accepts them.</li>
            {programme.vouchersEnabled ? <li>Or swap them for <Link to="/vouchers" className="underline">brand gift vouchers</Link>.</li> : null}
          </ul>
        )}
      </section>

      <section aria-labelledby="coins-history" className="surface p-5">
        <h2 id="coins-history" className="mb-3 text-lg font-bold">History</h2>
        {history.isLoading ? (
          <Skel className="h-24 rounded-xl" />
        ) : history.error ? (
          <ErrorState error={history.error} onRetry={() => history.refetch()} />
        ) : entries.length === 0 ? (
          <EmptyState icon={<Coins />} title="No coins yet" body="Complete an order at any shop to start earning." />
        ) : (
          <ul className="divide-y divide-dashed">
            {entries.map((e) => (
              <li key={e.id} className="flex items-start justify-between gap-4 py-3">
                <span className="min-w-0">
                  <span className="block font-semibold">{e.reason}</span>
                  <span className="text-sm text-muted-foreground">
                    {e.store?.name ? `${e.store.name} · ` : ""}
                    {e.order?.orderNumber ? <Link to="/orders/$orderId" params={{ orderId: e.order.id }} className="underline">{e.order.orderNumber}</Link> : null}
                    {e.order?.orderNumber ? " · " : ""}
                    {when(e.at)}
                    {e.pending && e.availableAt ? ` · usable from ${dateOnly(e.availableAt)}` : ""}
                  </span>
                </span>
                <span className={cn("numeric whitespace-nowrap font-bold", e.change > 0 ? "text-success" : e.change < 0 ? "text-destructive" : "text-muted-foreground")}>
                  {e.change > 0 ? `+${e.change}` : e.change < 0 ? `−${Math.abs(e.change)}` : `${e.coins} pending`}
                </span>
              </li>
            ))}
          </ul>
        )}
        {totalPages > 1 ? (
          <div className="mt-3 flex items-center gap-3 text-sm">
            <button type="button" className="rounded-lg border px-3 py-1.5 disabled:opacity-50" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Newer</button>
            <span className="text-muted-foreground">Page {page} of {totalPages}</span>
            <button type="button" className="rounded-lg border px-3 py-1.5 disabled:opacity-50" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Older</button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
