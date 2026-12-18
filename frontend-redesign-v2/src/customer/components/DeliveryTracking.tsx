import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bike } from "lucide-react";
import { endpoints } from "@/lib/cpse/endpoints";
import { formatWhen } from "@/lib/cpse/orderStatus";
import { cpse } from "@/customer/hooks";
import { ProofPhoto } from "@/components/cpse/ProofPhoto";

/**
 * CPSE delivery tracking (migration 0054): who is bringing the order, how far
 * along it is, and the code to give the rider at the door. Same content as the
 * original app's DeliveryTracking, in the V2 design.
 */

const OPEN = ["requested", "searching", "assigned", "picked_up", "in_transit"];
const WITH_RIDER = ["assigned", "picked_up", "in_transit"];

export function DeliveryTracking({ orderId, onMoved }: { orderId: string; onMoved?: () => void }) {
  const query = useQuery({
    queryKey: ["order-delivery", orderId],
    queryFn: cpse<{ delivery: any }>(() => endpoints.orders.delivery(orderId)),
    refetchInterval: (q) => (OPEN.includes((q.state.data as any)?.delivery?.status ?? "") ? 15_000 : false),
  });
  const delivery = query.data?.delivery ?? null;
  const status: string | undefined = delivery?.status;
  const last = useRef(status);
  useEffect(() => {
    if (last.current && last.current !== status) onMoved?.();
    last.current = status;
  }, [status, onMoved]);

  if (!delivery || status === "cancelled") return null;
  return (
    <section aria-labelledby="order-delivery" className="mt-3 rounded-2xl border p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 id="order-delivery" className="flex items-center gap-2 font-bold"><Bike className="h-4 w-4" /> Delivery</h2>
        <span className={status === "delivered" ? "rounded-full bg-success-soft px-2.5 py-0.5 text-xs font-semibold" : status === "failed" ? "rounded-full bg-destructive-soft px-2.5 py-0.5 text-xs font-semibold" : "rounded-full bg-primary-soft px-2.5 py-0.5 text-xs font-semibold"}>
          {delivery.statusLabel}
        </span>
      </div>
      {delivery.rider && WITH_RIDER.includes(status!) ? (
        <p className="mt-2 text-sm">
          <strong>{delivery.rider.name ?? "Your rider"}</strong>
          {delivery.rider.vehicleType ? ` · ${delivery.rider.vehicleType}` : ""}
          {delivery.providerLabel && delivery.provider !== "own_fleet" ? ` · ${delivery.providerLabel}` : ""}
          {delivery.rider.phone ? <span className="text-muted-foreground"> · {delivery.rider.phone}</span> : null}
        </p>
      ) : null}
      {delivery.dropOtp ? (
        <div aria-label="Delivery code" className="mt-3 flex items-center justify-between gap-3 rounded-xl bg-muted px-4 py-3 text-sm">
          <span>Give this code to the rider when your order arrives</span>
          <strong className="numeric text-2xl tracking-[0.25em]">{delivery.dropOtp}</strong>
        </div>
      ) : null}
      {status === "searching" || status === "requested" ? <p className="mt-2 text-sm text-muted-foreground">The shop has asked for a rider. You will see who is coming here.</p> : null}
      {status === "failed" ? <p className="mt-2 text-sm text-muted-foreground">The shop is arranging the delivery another way. They will keep you posted.</p> : null}
      {delivery.proofPhoto ? (
        <ProofPhoto className="mt-3 text-sm" takenAt={delivery.proofPhoto.takenAt}
          load={cpse<{ url: string }>(() => endpoints.orders.deliveryPhoto(orderId))} />
      ) : null}
      {delivery.timeline?.length ? (
        <ol className="mt-3 space-y-1 border-t border-dashed pt-3 text-sm">
          {delivery.timeline.filter((t: any) => t.status !== "requested").map((t: any, i: number) => (
            <li key={i}>{t.label} <span className="text-muted-foreground">· {formatWhen(t.at)}</span></li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
