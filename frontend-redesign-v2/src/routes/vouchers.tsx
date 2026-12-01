import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Gift, Copy, Check, Loader2 } from "lucide-react";
import { endpoints } from "@/lib/cpse/endpoints";
import { formatPaise } from "@/lib/cpse/money";
import { RequireAuth } from "@/customer/RequireAuth";
import { cpse } from "@/customer/hooks";
import { ErrorState, PageTitle, Skel } from "@/components/cpse/States";
import { Button } from "@/components/ui/button";

/**
 * Brand gift vouchers bought with CPSE coins (migration 0053). Same content
 * as the original app's /vouchers, in the V2 design. One request key per
 * purchase survives retries, so a double tap never buys twice.
 */
export const Route = createFileRoute("/vouchers")({
  head: () => ({
    meta: [
      { title: "Brand vouchers — CPSE" },
      { name: "description", content: "Swap your CPSE coins for brand gift vouchers." },
      { property: "og:title", content: "Brand vouchers — CPSE" },
      { property: "og:description", content: "Swap your CPSE coins for brand gift vouchers." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: () => (
    <RequireAuth>
      <VouchersPage />
    </RequireAuth>
  ),
});

const newKey = () => globalThis.crypto?.randomUUID?.() ?? `voucher-${Date.now()}-${Math.random()}`;
const dateOnly = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

function VoucherCode({ voucher }: { voucher: any }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2 rounded-xl border border-dashed border-border-strong bg-paper p-3">
      <p className="break-all font-mono text-base font-bold tracking-wide" aria-label="Voucher code">{voucher.code}</p>
      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {voucher.pin ? <span>PIN <strong className="numeric text-foreground">{voucher.pin}</strong></span> : null}
        {voucher.validUntil ? <span>Use by {dateOnly(voucher.validUntil)}</span> : null}
        <button
          type="button"
          className="inline-flex items-center gap-1 font-semibold text-foreground underline"
          onClick={async () => { try { await navigator.clipboard.writeText(voucher.code); setCopied(true); } catch { setCopied(false); } }}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? "Copied" : "Copy code"}
        </button>
      </div>
    </div>
  );
}

function VouchersPage() {
  const client = useQueryClient();
  const catalogue = useQuery({ queryKey: ["vouchers"], queryFn: cpse<any>(() => endpoints.vouchers.catalogue()) });
  const mine = useQuery({ queryKey: ["my-vouchers"], queryFn: cpse<any>(() => endpoints.vouchers.mine({ limit: 20 })) });
  const [choice, setChoice] = useState<{ brand: any; option: any; key: string } | null>(null);
  const [buying, setBuying] = useState(false);
  const [error, setError] = useState<any>(null);
  const [justBought, setJustBought] = useState<any>(null);

  if (catalogue.isLoading) return <div className="mx-auto max-w-3xl"><Skel className="h-48 rounded-2xl" /></div>;
  if (catalogue.error || !catalogue.data) return <div className="mx-auto max-w-3xl"><ErrorState error={catalogue.error} onRetry={() => catalogue.refetch()} /></div>;

  const { vouchersEnabled, availableCoins, redemptionSuspended, brands } = catalogue.data;
  const vouchers: any[] = mine.data?.vouchers ?? [];
  const refreshAll = () => {
    client.invalidateQueries({ queryKey: ["vouchers"] });
    client.invalidateQueries({ queryKey: ["my-vouchers"] });
    client.invalidateQueries({ queryKey: ["rewards"] });
  };

  const confirm = async () => {
    if (!choice || buying) return;
    setBuying(true);
    setError(null);
    try {
      const { data } = await endpoints.vouchers.buy({ brandId: choice.brand.id, valuePaise: choice.option.valuePaise }, choice.key);
      setJustBought(data.voucher);
      setChoice(null);
      refreshAll();
    } catch (cause: any) {
      setError(cause);
      // A definite refusal: next try is a new purchase. A network error keeps the key.
      if (cause?.status && cause.status < 500) setChoice((c) => (c ? { ...c, key: newKey() } : c));
    } finally {
      setBuying(false);
    }
  };

  const recheck = async (voucher: any) => {
    try {
      const { data } = await endpoints.vouchers.one(voucher.id);
      if (justBought?.id === voucher.id) setJustBought(data.voucher);
      refreshAll();
    } catch (cause) {
      setError(cause);
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageTitle eyebrow="Rewards" title="Brand vouchers" body={`Swap your CPSE coins for gift vouchers. You have ${availableCoins} coins.`} />

      {justBought ? (
        <section role="status" aria-live="polite" className={justBought.status === "failed" ? "rounded-2xl bg-destructive-soft p-4 text-sm" : "rounded-2xl bg-success-soft p-4 text-sm"}>
          {justBought.status === "issued" ? (
            <>
              <p className="font-bold">Your {justBought.brand.name} voucher worth {formatPaise(justBought.valuePaise)} is ready.</p>
              <VoucherCode voucher={justBought} />
            </>
          ) : justBought.status === "issuing" ? (
            <>
              <p className="font-bold">{justBought.brand.name} is still issuing your voucher.</p>
              <p className="mt-1">Your coins are held, not lost. It usually takes a minute; it also appears below when ready.</p>
              <Button size="sm" variant="outline" className="mt-2" onClick={() => recheck(justBought)}>Check again</Button>
            </>
          ) : (
            <p className="font-bold">{justBought.failureReason}</p>
          )}
        </section>
      ) : null}

      {!vouchersEnabled ? (
        <p className="surface p-5 text-sm text-muted-foreground">Vouchers are not available right now. Your coins are kept, and you can still use them at checkout.</p>
      ) : redemptionSuspended ? (
        <p className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">Using coins is paused on your account. Contact CPSE support if you think this is a mistake.</p>
      ) : brands.length === 0 ? (
        <p className="surface p-5 text-sm text-muted-foreground">No vouchers on offer yet. Check back soon.</p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2" aria-label="Vouchers you can get">
          {brands.map((brand: any) => (
            <li key={brand.id} className="surface p-4">
              <div className="flex items-center gap-2">
                <Gift className="h-5 w-5 text-primary-strong" />
                <h2 className="text-lg font-bold">{brand.name}</h2>
              </div>
              {brand.category ? <p className="text-xs text-muted-foreground">{brand.category}</p> : null}
              {brand.description ? <p className="mt-1 text-sm text-muted-foreground">{brand.description}</p> : null}
              <div className="mt-3 flex flex-wrap gap-2">
                {brand.options.map((option: any) => (
                  <Button
                    key={option.valuePaise}
                    size="sm"
                    variant="outline"
                    disabled={buying || option.coins > availableCoins}
                    onClick={() => { setError(null); setChoice({ brand, option, key: newKey() }); }}
                    aria-label={`${brand.name} ${formatPaise(option.valuePaise)} for ${option.coins} coins`}
                  >
                    {formatPaise(option.valuePaise)} · {option.coins} coins
                  </Button>
                ))}
              </div>
              {brand.terms ? <details className="mt-2 text-xs text-muted-foreground"><summary>Terms</summary><p className="mt-1">{brand.terms}</p></details> : null}
            </li>
          ))}
        </ul>
      )}

      {choice ? (
        <section className="surface p-5" role="dialog" aria-modal="false" aria-labelledby="voucher-confirm">
          <h2 id="voucher-confirm" className="text-lg font-bold">Get a {choice.brand.name} voucher worth {formatPaise(choice.option.valuePaise)}?</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {choice.option.coins} coins will be used ({availableCoins - choice.option.coins} left). Once the voucher is issued the coins cannot be returned.
          </p>
          {error ? <p role="alert" className="mt-3 rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">{error.message}</p> : null}
          <div className="mt-4 flex gap-2">
            <Button onClick={confirm} disabled={buying}>{buying ? <><Loader2 className="h-4 w-4 animate-spin" /> Getting your voucher…</> : `Use ${choice.option.coins} coins`}</Button>
            <Button variant="ghost" onClick={() => setChoice(null)} disabled={buying}>Cancel</Button>
          </div>
        </section>
      ) : error ? (
        <p role="alert" className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">{error.message}</p>
      ) : null}

      <section aria-labelledby="my-vouchers" className="surface p-5">
        <h2 id="my-vouchers" className="mb-3 text-lg font-bold">Your vouchers</h2>
        {mine.isLoading ? <Skel className="h-20 rounded-xl" /> : mine.error ? (
          <ErrorState error={mine.error} onRetry={() => mine.refetch()} />
        ) : vouchers.length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet. <Link to="/coins" className="underline">See your coins</Link></p>
        ) : (
          <ul className="divide-y">
            {vouchers.map((voucher) => (
              <li key={voucher.id} className="py-3 text-sm">
                <p><strong>{voucher.brand.name}</strong> · {formatPaise(voucher.valuePaise)} <span className="text-muted-foreground">· {voucher.coins} coins</span></p>
                {voucher.status === "issued" ? <VoucherCode voucher={voucher} /> : null}
                {voucher.status === "issuing" ? (
                  <p className="mt-1 text-muted-foreground">Being issued; your coins are held. <button type="button" className="font-semibold underline" onClick={() => recheck(voucher)}>Check again</button></p>
                ) : null}
                {voucher.status === "failed" ? <p className="mt-1 text-muted-foreground">{voucher.failureReason}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
