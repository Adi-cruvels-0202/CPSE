import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { deliveryApi, type DeliveryPreferenceValue } from "../../api/ops";
import { errorMessage } from "../../api/client";
import { useToast } from "../../hooks/useToast";

/**
 * Who delivers this shop's orders by default (migration 0068). Saved the
 * moment it is picked; each order can still go the other way.
 */

const OPTIONS: { value: DeliveryPreferenceValue; label: string; hint: string }[] = [
  { value: "ask", label: "Ask me on each order", hint: "You choose from the order." },
  {
    value: "cpse",
    label: "Always request CPSE delivery",
    hint: "We look for a rider as soon as you start preparing an order.",
  },
  {
    value: "own",
    label: "I deliver myself",
    hint: "You can still ask for a CPSE rider on any order.",
  },
];

export function DeliveryPreference({ storeId }: { storeId: string }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const key = ["delivery-preference", storeId];
  const query = useQuery({ queryKey: key, queryFn: () => deliveryApi.preference(storeId) });
  const save = useMutation({
    mutationFn: (preference: DeliveryPreferenceValue) =>
      deliveryApi.savePreference(storeId, preference),
    onSuccess: (data) => {
      queryClient.setQueryData(key, data);
      queryClient.invalidateQueries({ queryKey: ["delivery", storeId] });
      showToast("Delivery choice saved", "success");
    },
    onError: (err) => showToast(errorMessage(err), "error"),
  });

  // Nothing to choose until CPSE delivery is switched on for shops.
  if (!query.data?.deliveryOn) return null;
  const chosen = save.isPending ? save.variables : query.data.preference;

  return (
    <fieldset className="mt-2 border-t pt-4" disabled={save.isPending}>
      <legend className="float-left mb-2 w-full text-sm font-semibold">
        Who delivers your orders?
      </legend>
      <div className="clear-both space-y-2">
        {OPTIONS.map((option) => (
          <label
            key={option.value}
            className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 ${chosen === option.value ? "border-ink bg-paper" : ""}`}
          >
            <input
              type="radio"
              name="delivery-preference"
              className="mt-1 h-4 w-4 accent-current"
              checked={chosen === option.value}
              onChange={() => save.mutate(option.value)}
            />
            <span>
              <span className="block text-sm font-medium">{option.label}</span>
              <span className="tiny">{option.hint}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
