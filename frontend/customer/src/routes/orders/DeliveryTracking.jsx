import { useEffect, useRef } from 'react';
import { endpoints } from '../../lib/endpoints.js';
import { useApiQuery } from '../../hooks/useApiQuery.js';
import { formatWhen } from '../../lib/orderStatus.js';

/**
 * CPSE delivery tracking (migration 0054): who is bringing the order, how far
 * along it is, and the code to give the rider at the door. Refreshes while the
 * delivery is moving. Shows nothing when the shop delivers with its own staff.
 */

const OPEN = ['requested', 'searching', 'assigned', 'picked_up', 'in_transit'];
const WITH_RIDER = ['assigned', 'picked_up', 'in_transit'];
const VEHICLE = { bicycle: 'bicycle', scooter: 'scooter', motorbike: 'motorbike', car: 'car' };

export function DeliveryTracking({ orderId, onDelivered }) {
  const { data, refetch } = useApiQuery(() => endpoints.orders.delivery(orderId), [orderId]);
  const delivery = data?.delivery ?? null;
  const status = delivery?.status;
  const lastStatus = useRef(status);

  useEffect(() => {
    if (!OPEN.includes(status)) return undefined;
    const timer = setInterval(() => refetch(), 15_000);
    return () => clearInterval(timer);
  }, [status, refetch]);

  // The order itself moves when the rider picks up or delivers: refresh it too.
  useEffect(() => {
    if (lastStatus.current && lastStatus.current !== status) onDelivered?.();
    lastStatus.current = status;
  }, [status, onDelivered]);

  if (!delivery || status === 'cancelled') return null;

  return (
    <section className="card stack order-delivery" aria-labelledby="order-delivery-title">
      <div className="spread">
        <h2 id="order-delivery-title" className="order__section-title">Delivery</h2>
        <span className={`status ${status === 'delivered' ? 'status--done' : status === 'failed' ? 'status--stopped' : 'status--active'}`}>{delivery.statusLabel}</span>
      </div>

      {delivery.rider && WITH_RIDER.includes(status) ? (
        <p style={{ margin: 0 }}>
          <strong>{delivery.rider.name ?? 'Your rider'}</strong>
          {delivery.rider.vehicleType ? ` · ${VEHICLE[delivery.rider.vehicleType] ?? delivery.rider.vehicleType}` : ''}
          {delivery.providerLabel && delivery.provider !== 'own_fleet' ? ` · ${delivery.providerLabel}` : ''}
          {delivery.rider.phone ? <span className="muted"> · {delivery.rider.phone}</span> : null}
        </p>
      ) : null}

      {delivery.dropOtp ? (
        <div className="order-delivery__otp" aria-label="Delivery code">
          <span>Give this code to the rider when your order arrives</span>
          <strong className="numeric">{delivery.dropOtp}</strong>
        </div>
      ) : null}

      {status === 'searching' || status === 'requested' ? <p className="muted" style={{ margin: 0 }}>The shop has asked for a rider. You will see who is coming here.</p> : null}
      {status === 'failed' ? <p className="muted" style={{ margin: 0 }}>The shop is arranging the delivery another way. They will keep you posted.</p> : null}

      {delivery.timeline?.length ? (
        <ol className="order-delivery__timeline">
          {delivery.timeline.filter((t) => t.status !== 'requested').map((t, i) => <li key={i}>{t.label} · <span className="muted">{formatWhen(t.at)}</span></li>)}
        </ol>
      ) : null}
    </section>
  );
}
