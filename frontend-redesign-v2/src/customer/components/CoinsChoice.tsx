import { Coins } from "lucide-react";
import { formatPaise } from "@/lib/cpse/money";

/**
 * CPSE coins at checkout (migration 0052): one wallet across every shop,
 * separate from each shop's points. The quote's `coins` says how many can be
 * used here; this asks for the most allowed, or none.
 */

export type QuoteCoins = {
  availableCoins: number;
  maxRedeemableCoins: number;
  coinValuePaise: number;
  coinsUsed: number;
  discountPaise: number;
  canUse: boolean;
  reason: string | null;
  /** Cart lines the shop keeps out of coin payments (migration 0058). */
  excludedItemIds?: string[];
};

const REASONS: Record<string, string> = {
  programme_off: "Coins cannot be used at checkout right now.",
  shop_not_participating: "This shop does not accept CPSE coins.",
  shop_type_excluded: "Coins cannot be used at this kind of shop.",
  suspended: "Using coins is paused on your account.",
  not_with_coupons: "Coins cannot be combined with a coupon.",
  below_min_order: "This order is too small to use coins on.",
  below_min_redeem: "You need a few more coins to use them.",
  online_only: "Pay online to use them. Coins can't be used with cash or khata.",
  items_excluded: "The shop does not take coins for the items in this order.",
};

const excludedNote = (coins: QuoteCoins) => {
  const n = coins.excludedItemIds?.length ?? 0;
  return n > 0 ? ` ${n === 1 ? "1 item" : `${n} items`} in this order can't be paid for with coins.` : "";
};

export function CoinsChoice({
  coins, redeemCoins, onChange, disabled, label = "Use CPSE coins",
}: { coins?: QuoteCoins | null; redeemCoins: number; onChange: (coins: number) => void; disabled?: boolean; label?: string }) {
  if (!coins || coins.availableCoins <= 0) return null;
  const max = coins.maxRedeemableCoins ?? 0;
  if (!coins.canUse || max <= 0) {
    return (
      <p className="flex items-start gap-2 rounded-xl bg-muted px-3 py-2 text-sm text-muted-foreground">
        <Coins className="mt-0.5 h-4 w-4 shrink-0" />
        <span>You have {coins.availableCoins} CPSE coins. {REASONS[coins.reason ?? ""] ?? "Coins cannot be used on this order."}</span>
      </p>
    );
  }
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border px-3 py-2.5 text-sm has-[:checked]:border-success has-[:checked]:bg-success-soft">
      <input
        type="checkbox"
        className="mt-1 h-4 w-4 accent-[var(--success,currentColor)]"
        checked={redeemCoins > 0}
        onChange={(e) => onChange(e.target.checked ? max : 0)}
        disabled={disabled}
        aria-label={label}
      />
      <span className="min-w-0">
        <span className="block font-semibold">
          {label} · you have {coins.availableCoins} ({formatPaise(coins.availableCoins * coins.coinValuePaise)})
        </span>
        <span className="block text-muted-foreground">
          {redeemCoins > 0 && coins.coinsUsed > 0
            ? `Using ${coins.coinsUsed} coins: ${formatPaise(coins.discountPaise)} off.`
            : `Up to ${max} coins (${formatPaise(max * coins.coinValuePaise)}) on this order.`}
          {excludedNote(coins)}
        </span>
      </span>
    </label>
  );
}

/** Keeps a coin request within what the latest quote allows. */
export function clampCoins(coins: QuoteCoins | null | undefined, requested: number): number {
  if (!coins || requested === 0) return requested;
  if (!coins.canUse) return 0;
  return Math.min(requested, coins.maxRedeemableCoins);
}
