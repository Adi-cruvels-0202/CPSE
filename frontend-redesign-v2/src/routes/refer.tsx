import { useState, type FormEvent } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Share2 } from "lucide-react";
import { endpoints } from "@/lib/cpse/endpoints";
import { formatPaise } from "@/lib/cpse/money";
import { RequireAuth } from "@/customer/RequireAuth";
import { cpse } from "@/customer/hooks";
import { ErrorState, PageTitle, Skel } from "@/components/cpse/States";
import { Button } from "@/components/ui/button";

/**
 * Refer a friend (migration 0055). Same content as the original app's /refer,
 * in the V2 design.
 */
export const Route = createFileRoute("/refer")({
  head: () => ({
    meta: [
      { title: "Refer a friend — CPSE" },
      { name: "description", content: "Share your code: you and your friend both get CPSE coins." },
      { property: "og:title", content: "Refer a friend — CPSE" },
      { property: "og:description", content: "Share your code: you and your friend both get CPSE coins." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: () => (
    <RequireAuth>
      <ReferPage />
    </RequireAuth>
  ),
});

const STATUS: Record<string, string> = { pending: "Waiting for their first order", rewarded: "Coins added", rejected: "Not eligible" };

function ReferPage() {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["referral"], queryFn: cpse<any>(() => endpoints.referral.mine()) });
  const [copied, setCopied] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<any>(null);

  if (query.isLoading) return <div className="mx-auto max-w-3xl"><Skel className="h-48 rounded-2xl" /></div>;
  if (query.error || !query.data) return <div className="mx-auto max-w-3xl"><ErrorState error={query.error} onRetry={() => query.refetch()} /></div>;
  const r = query.data;

  const share = async () => {
    const text = `Shop from local stores on CPSE. Join with my code ${r.code} and we both get CPSE coins: ${r.shareUrl}`;
    try {
      if (navigator.share) {
        await navigator.share({ title: "Join me on CPSE", text, url: r.shareUrl });
        return;
      }
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const apply = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await endpoints.referral.apply(code.trim());
      setCode("");
      await client.invalidateQueries({ queryKey: ["referral"] });
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageTitle
        eyebrow="Rewards"
        title="Refer a friend"
        body={r.enabled
          ? `When a friend joins with your code and completes their first order${r.minOrderPaise ? ` of ${formatPaise(r.minOrderPaise)} or more` : ""}, you get ${r.referrerBonus} CPSE coins and they get ${r.refereeBonus}.`
          : "Referrals are not running right now. Your code still works when they start again."}
      />

      <section aria-labelledby="refer-code" className="rounded-3xl bg-ink p-6 text-ink-foreground">
        <h2 id="refer-code" className="text-sm text-ink-muted">Your code</h2>
        <p aria-label="Your referral code" className="numeric font-mono text-3xl font-extrabold tracking-widest">{r.code}</p>
        <Button className="mt-4" variant="secondary" onClick={share}><Share2 className="h-4 w-4" /> {copied ? "Copied — paste it to a friend" : "Share your code"}</Button>
        <p className="mt-3 text-sm text-ink-muted">Coins are added after the friend's order is completed. See them in <Link to="/coins" className="underline">CPSE coins</Link>.</p>
      </section>

      {r.canEnterCode ? (
        <form onSubmit={apply} className="surface space-y-3 p-5" aria-labelledby="refer-enter">
          <h2 id="refer-enter" className="text-lg font-bold">Got a friend's code?</h2>
          <p className="text-sm text-muted-foreground">Enter it before your first order.</p>
          <div className="flex gap-2">
            <input aria-label="Friend's code" value={code} maxLength={12} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="ABCD2345"
              className="h-10 min-w-0 flex-1 rounded-full border border-input bg-paper px-4 text-sm uppercase outline-none focus:border-border-strong" />
            <Button type="submit" variant="outline" size="sm" className="h-10" disabled={busy || code.trim().length < 6}>Use code</Button>
          </div>
          {error ? <p role="alert" className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">{error.message}</p> : null}
        </form>
      ) : r.referredBy ? (
        <p className="surface p-5 text-sm text-muted-foreground">You joined with a friend's code — {(STATUS[r.referredBy.status] ?? r.referredBy.status).toLowerCase()}.</p>
      ) : null}

      <section aria-labelledby="refer-friends" className="surface p-5">
        <h2 id="refer-friends" className="mb-3 text-lg font-bold">Friends who joined</h2>
        {r.invited.length === 0 ? <p className="text-sm text-muted-foreground">Nobody yet. Share your code to start.</p> : (
          <ul className="divide-y">
            {r.invited.map((f: any) => (
              <li key={f.id} className="flex justify-between py-2 text-sm"><span>{f.name}</span><span className="text-muted-foreground">{STATUS[f.status] ?? f.status}</span></li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
