import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { deliveryApi, type StoreDelivery } from '../../api/ops';
import { errorMessage } from '../../api/client';
import { useToast } from '../../hooks/useToast';
import { formatDateTime } from '../../components/common/ui';
import { IconTruck } from '../../components/icons/Icons';
import { ProofPhoto } from '@/components/cpse/ProofPhoto';

/**
 * CPSE delivery on a delivery order (migration 0054). The shop asks for a
 * rider; CPSE finds one of its own riders or a partner (Rapido, Uber Direct).
 * The shop sees who is coming and the pickup code to tell them; the order
 * then moves by itself: picked up → out for delivery, delivered → completed.
 */

export const DELIVERY_OPEN = ['requested', 'searching', 'assigned', 'picked_up', 'in_transit'];

export function useOrderDelivery(storeId: string, orderId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['delivery', storeId, orderId],
    queryFn: () => deliveryApi.get(storeId, orderId),
    enabled,
    // While it is moving, keep it fresh: a rider is assigned within a minute or two.
    refetchInterval: (query) => (DELIVERY_OPEN.includes(query.state.data?.delivery?.status ?? '') ? 15_000 : false),
  });
}

const TONE: Record<string, string> = {
  delivered: 'badge-success', failed: 'badge-danger', cancelled: 'badge-danger',
  assigned: 'badge-info', picked_up: 'badge-info', in_transit: 'badge-info',
};

export function DeliveryPanel({ storeId, orderId, onChanged }: { storeId: string; orderId: string; onChanged: () => void }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const query = useOrderDelivery(storeId, orderId, true);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');

  const refresh = (delivery?: StoreDelivery) => {
    queryClient.invalidateQueries({ queryKey: ['delivery', storeId, orderId] });
    queryClient.invalidateQueries({ queryKey: ['orders', storeId] });
    onChanged();
    return delivery;
  };
  const request = useMutation({
    mutationFn: () => deliveryApi.request(storeId, orderId),
    onSuccess: ({ delivery }) => {
      refresh(delivery);
      showToast(delivery.status === 'failed' ? delivery.failureReason ?? 'No rider is available right now.' : 'Looking for a rider. You will see who is coming here.', delivery.status === 'failed' ? 'error' : 'success');
    },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const cancel = useMutation({
    mutationFn: () => deliveryApi.cancel(storeId, orderId, reason.trim()),
    onSuccess: () => { refresh(); setCancelling(false); setReason(''); showToast('Delivery cancelled. You can ask again or deliver it yourself.', 'success'); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });

  if (query.isLoading || !query.data) return null;
  const { delivery, canRequest, deliveryOn, preference } = query.data;
  if (!deliveryOn && !delivery) return null;
  const open = delivery && DELIVERY_OPEN.includes(delivery.status);
  const beforePickup = delivery && ['requested', 'searching', 'assigned'].includes(delivery.status);

  return (
    <section className="delivery-panel" aria-label="CPSE delivery">
      <div className="delivery-panel__head">
        <h3><IconTruck size={16} /> CPSE delivery</h3>
        {delivery && <span className={`badge ${TONE[delivery.status] ?? 'badge-warning'}`}>{delivery.statusLabel}</span>}
      </div>

      {!delivery && (
        <p className="tiny">
          {preference === 'cpse' && canRequest
            ? 'We ask for a rider by itself when you start preparing. You can also ask now.'
            : preference === 'own'
              ? 'You deliver this one yourself. Can’t this time? Ask CPSE for a rider.'
              : 'Ask CPSE for a rider when the order is packed or nearly ready. You will see who is coming and the code to give them.'}
        </p>
      )}

      {delivery && (
        <div className="delivery-panel__body">
          {delivery.providerLabel && <div className="detail-row"><span className="detail-label">By</span><span>{delivery.providerLabel}{delivery.bookingRef ? ` · ${delivery.bookingRef}` : ''}</span></div>}
          {delivery.rider && (
            <div className="detail-row">
              <span className="detail-label">Rider</span>
              <span>{delivery.rider.name ?? '—'}{delivery.rider.phone ? <> · <a href={`tel:${delivery.rider.phone}`}>{delivery.rider.phone}</a></> : null}{delivery.rider.vehicleNumber ? ` · ${delivery.rider.vehicleNumber}` : ''}</span>
            </div>
          )}
          {delivery.pickupOtp && (
            <div className="delivery-panel__otp" aria-label="Pickup code">
              <span>Pickup code — tell the rider</span>
              <strong className="numeric">{delivery.pickupOtp}</strong>
            </div>
          )}
          {delivery.status === 'searching' && <p className="tiny">Offering it to the nearest free rider. If nobody takes it, a delivery partner is booked.</p>}
          {delivery.failureReason && ['failed'].includes(delivery.status) && <p className="tiny" role="alert">{delivery.failureReason}</p>}
          {delivery.proofPhoto && <ProofPhoto className="tiny" takenAt={delivery.proofPhoto.takenAt} load={() => deliveryApi.proofPhoto(storeId, orderId)} />}
          {delivery.timeline.length > 0 && (
            <ol className="delivery-panel__timeline">
              {delivery.timeline.map((t, i) => <li key={i}>{formatDateTime(t.at)} — {t.label}{t.note ? `: ${t.note}` : ''}</li>)}
            </ol>
          )}
        </div>
      )}

      <div className="delivery-panel__actions">
        {canRequest && (
          <button type="button" className={`btn ${preference === 'own' && !delivery ? 'btn-secondary' : 'btn-primary'}`} disabled={request.isPending} onClick={() => request.mutate()}>
            <IconTruck size={16} /> {request.isPending ? 'Finding a rider…' : delivery ? 'Ask for a rider again' : 'Request CPSE delivery'}
          </button>
        )}
        {open && beforePickup && !cancelling && (
          <button type="button" className="btn btn-secondary" onClick={() => setCancelling(true)}>Cancel delivery</button>
        )}
      </div>
      {cancelling && (
        <form className="delivery-panel__cancel" onSubmit={(e) => { e.preventDefault(); if (reason.trim().length >= 3) cancel.mutate(); }}>
          <label className="input-label" htmlFor="delivery-cancel-reason">Why cancel the delivery?</label>
          <input id="delivery-cancel-reason" className="input-field" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Customer will collect" />
          <div className="delivery-panel__actions">
            <button type="submit" className="btn btn-danger" disabled={cancel.isPending || reason.trim().length < 3}>Cancel delivery</button>
            <button type="button" className="btn btn-secondary" onClick={() => setCancelling(false)}>Keep it</button>
          </div>
        </form>
      )}
    </section>
  );
}
