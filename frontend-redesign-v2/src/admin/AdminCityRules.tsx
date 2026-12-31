import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "@/merchant/api/client";
import { useToast } from "@/merchant/hooks/useToast";
import { formatPaise } from "@/merchant/lib/money";
import { EmptyState, ErrorState, Spinner } from "@/merchant/components/common/ui";
import { IconGlobe } from "@/merchant/components/icons/Icons";
import { adminApi, type CityRule, type CityRuleFields, type RewardSettings } from "./adminApi";

/**
 * Admin → Rewards → Rules by city (migration 0063). A city can replace part of
 * the platform's coin rules for its shops: how many coins an order earns and
 * how many a customer may use. A blank field keeps the platform setting.
 */

const title = (city: string) => city.replace(/\b\p{L}/gu, (c) => c.toUpperCase());

type Toggle = "" | "on" | "off";
type Form = Record<keyof CityRuleFields, string>;

const NUMBER_FIELDS: {
  key: keyof CityRuleFields;
  label: string;
  rupees?: boolean;
  platform: (s: RewardSettings) => string;
}[] = [
  {
    key: "earnCoinsPer100",
    label: "Coins per ₹100 spent",
    platform: (s) => String(s.earnCoinsPer100),
  },
  {
    key: "minOrderPaiseToEarn",
    label: "Minimum order to earn (₹)",
    rupees: true,
    platform: (s) => (s.minOrderPaiseToEarn ? formatPaise(s.minOrderPaiseToEarn) : "any order"),
  },
  {
    key: "maxCoinsPerOrder",
    label: "Most coins from one order",
    platform: (s) => (s.maxCoinsPerOrder == null ? "no limit" : String(s.maxCoinsPerOrder)),
  },
  {
    key: "maxRedeemPercent",
    label: "Coins can pay for up to (%)",
    platform: (s) => `${s.maxRedeemPercent}%`,
  },
  {
    key: "minOrderPaiseToRedeem",
    label: "Minimum order to use coins (₹)",
    rupees: true,
    platform: (s) => (s.minOrderPaiseToRedeem ? formatPaise(s.minOrderPaiseToRedeem) : "any order"),
  },
  {
    key: "maxRedeemCoinsPerOrder",
    label: "Most coins used on one order",
    platform: (s) =>
      s.maxRedeemCoinsPerOrder == null ? "no limit" : String(s.maxRedeemCoinsPerOrder),
  },
  {
    key: "maxRedeemPaisePerOrder",
    label: "Biggest coin discount on one order (₹)",
    rupees: true,
    platform: (s) =>
      s.maxRedeemPaisePerOrder == null ? "no limit" : formatPaise(s.maxRedeemPaisePerOrder),
  },
];

const toForm = (rule: CityRule | null): Form => {
  const toggle = (v: boolean | null | undefined): Toggle => (v == null ? "" : v ? "on" : "off");
  const form = {
    earningEnabled: toggle(rule?.earningEnabled),
    redemptionEnabled: toggle(rule?.redemptionEnabled),
  } as Form;
  for (const { key, rupees } of NUMBER_FIELDS) {
    const value = rule?.[key] as number | null | undefined;
    form[key] = value == null ? "" : String(rupees ? value / 100 : value);
  }
  return form;
};

/** One line saying what differs from the platform. */
export function describeRule(rule: CityRule): string {
  const parts: string[] = [];
  if (rule.earningEnabled === false) parts.push("no coins earned");
  else if (rule.earningEnabled === true) parts.push("earning on");
  if (rule.earnCoinsPer100 != null) parts.push(`${rule.earnCoinsPer100} coins per ₹100`);
  if (rule.minOrderPaiseToEarn != null)
    parts.push(`earn from ${formatPaise(rule.minOrderPaiseToEarn)}`);
  if (rule.maxCoinsPerOrder != null) parts.push(`at most ${rule.maxCoinsPerOrder} coins an order`);
  if (rule.redemptionEnabled === false) parts.push("coins cannot be used");
  else if (rule.redemptionEnabled === true) parts.push("coins can be used");
  if (rule.maxRedeemPercent != null) parts.push(`up to ${rule.maxRedeemPercent}% paid in coins`);
  if (rule.minOrderPaiseToRedeem != null)
    parts.push(`use from ${formatPaise(rule.minOrderPaiseToRedeem)}`);
  if (rule.maxRedeemCoinsPerOrder != null)
    parts.push(`at most ${rule.maxRedeemCoinsPerOrder} coins used`);
  if (rule.maxRedeemPaisePerOrder != null)
    parts.push(`discount up to ${formatPaise(rule.maxRedeemPaisePerOrder)}`);
  return parts.length ? parts.join(" · ") : "Same as the platform";
}

export function CityRules({ canConfigure }: { canConfigure: boolean }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const list = useQuery({ queryKey: ["admin-city-rules"], queryFn: () => adminApi.cityRules() });
  const platform = useQuery({
    queryKey: ["admin-reward-settings"],
    queryFn: () => adminApi.rewardSettings(),
  });
  const [editing, setEditing] = useState<{ city: string; form: Form } | null>(null);
  const [newCity, setNewCity] = useState("");

  const done = (message: string) => {
    queryClient.invalidateQueries({ queryKey: ["admin-city-rules"] });
    queryClient.invalidateQueries({ queryKey: ["admin-log"] });
    setEditing(null);
    setNewCity("");
    showToast(message, "success");
  };
  const save = useMutation({
    mutationFn: ({ city, body }: { city: string; body: Partial<CityRuleFields> }) =>
      adminApi.saveCityRule(city, body),
    onSuccess: ({ rule }) =>
      done(`Saved. Orders at shops in ${title(rule.city)} follow these rules from now on.`),
    onError: (err) => showToast(errorMessage(err), "error"),
  });
  const remove = useMutation({
    mutationFn: (city: string) => adminApi.removeCityRule(city),
    onSuccess: (_data, city) => done(`${title(city)} follows the platform rules again.`),
    onError: (err) => showToast(errorMessage(err), "error"),
  });

  if (list.isLoading) return <Spinner large />;
  if (list.error || !list.data)
    return <ErrorState error={list.error} onRetry={() => list.refetch()} />;
  const { rules, cities } = list.data;
  const settings = platform.data?.settings;
  const withRules = new Set(rules.map((r) => r.city));
  const open = cities.filter((c) => !withRules.has(c.city));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    const { form } = editing;
    const toggle = (v: string) => (v === "" ? null : v === "on");
    const body: Partial<CityRuleFields> = {
      earningEnabled: toggle(form.earningEnabled),
      redemptionEnabled: toggle(form.redemptionEnabled),
    };
    for (const { key, rupees } of NUMBER_FIELDS) {
      const raw = form[key].trim();
      (body as Record<string, number | null>)[key] =
        raw === "" ? null : rupees ? Math.round(Number(raw) * 100) : Number(raw);
    }
    save.mutate({ city: editing.city, body });
  };

  const setField = (key: keyof CityRuleFields, value: string) =>
    editing && setEditing({ ...editing, form: { ...editing.form, [key]: value } });

  return (
    <div className="stack">
      <p className="muted">
        A city can change how many coins its shops give and how many a customer may use there.
        Everything left blank follows the platform rules. Coin value, the return window, expiry,
        excluded shop types, bonuses, referrals and vouchers stay the same everywhere. An order
        follows the rules of its shop&rsquo;s city.
      </p>

      {rules.length === 0 ? (
        <EmptyState
          icon={<IconGlobe size={22} />}
          title="No city has its own rules"
          description="Every shop follows the platform rules."
        />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>City</th>
                <th>Shops</th>
                <th>Differs from the platform</th>
                {canConfigure && <th aria-label="Actions" />}
              </tr>
            </thead>
            <tbody>
              {rules.map((rule) => (
                <tr key={rule.city}>
                  <td>{title(rule.city)}</td>
                  <td>{rule.shops}</td>
                  <td>{describeRule(rule)}</td>
                  {canConfigure && (
                    <td className="table-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setEditing({ city: rule.city, form: toForm(rule) })}
                      >
                        Edit
                      </button>{" "}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={remove.isPending}
                        onClick={() => remove.mutate(rule.city)}
                      >
                        Use platform rules
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canConfigure && !editing && (
        <form
          className="card rewards-form"
          onSubmit={(e) => {
            e.preventDefault();
            const city = newCity.trim().toLowerCase();
            if (!city) return;
            const existing = rules.find((r) => r.city === city) ?? null;
            setEditing({ city, form: toForm(existing) });
          }}
        >
          <label className="input-label" htmlFor="city-rule-new">
            Set rules for a city
          </label>
          <input
            id="city-rule-new"
            className="input-field"
            list="city-rule-cities"
            placeholder="City, e.g. Chennai"
            value={newCity}
            onChange={(e) => setNewCity(e.target.value)}
            maxLength={100}
          />
          <datalist id="city-rule-cities">
            {open.map((c) => (
              <option
                key={c.city}
                value={title(c.city)}
              >{`${c.shops} shop${c.shops === 1 ? "" : "s"}`}</option>
            ))}
          </datalist>
          <div>
            <button type="submit" className="btn btn-primary" disabled={!newCity.trim()}>
              Continue
            </button>
          </div>
        </form>
      )}

      {editing && (
        <form
          className="card rewards-form"
          onSubmit={submit}
          aria-label={`Coin rules for ${title(editing.city)}`}
        >
          <h3 className="admin-section-title">Coin rules for {title(editing.city)}</h3>
          <div className="rewards-grid">
            {(["earningEnabled", "redemptionEnabled"] as const).map((key) => (
              <div className="input-wrapper" key={key}>
                <label className="input-label" htmlFor={`city-${key}`}>
                  {key === "earningEnabled" ? "Earning coins on orders" : "Using coins at checkout"}
                </label>
                <select
                  id={`city-${key}`}
                  className="input-field"
                  value={editing.form[key]}
                  onChange={(e) => setField(key, e.target.value)}
                >
                  <option value="">
                    As the platform
                    {settings
                      ? ` (${(key === "earningEnabled" ? settings.isActive : settings.redemptionEnabled) ? "on" : "off"})`
                      : ""}
                  </option>
                  <option value="on">On in this city</option>
                  <option value="off">Off in this city</option>
                </select>
                {key === "redemptionEnabled" && (
                  <p className="tiny">
                    When the platform turns using coins off, it is off in every city.
                  </p>
                )}
              </div>
            ))}
            {NUMBER_FIELDS.map(({ key, label, platform: shown }) => (
              <div className="input-wrapper" key={key}>
                <label className="input-label" htmlFor={`city-${key}`}>
                  {label}
                </label>
                <input
                  id={`city-${key}`}
                  className="input-field"
                  inputMode="decimal"
                  value={editing.form[key]}
                  onChange={(e) => setField(key, e.target.value)}
                  placeholder="As the platform"
                />
                {settings && <p className="tiny">Platform: {shown(settings)}</p>}
              </div>
            ))}
          </div>
          <p className="tiny">
            Earning on in a city still needs the programme switched on for the platform.
          </p>
          <div className="row">
            <button type="submit" className="btn btn-primary" disabled={save.isPending}>
              Save rules for {title(editing.city)}
            </button>{" "}
            <button type="button" className="btn btn-ghost" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
