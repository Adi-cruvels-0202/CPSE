import { useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../../lib/endpoints.js';
import { useApiQuery } from '../../hooks/useApiQuery.js';
import { useSubmit } from '../../hooks/useSubmit.js';
import { formatPaise } from '../../lib/money.js';
import {
  REFUND_WORKING_DAYS,
  formatWhen,
  meaningFor,
  paymentFor,
  toneFor,
} from '../../lib/orderStatus.js';
import { RemoteImage } from '../../components/RemoteImage.jsx';
import { ErrorState, LoadingBlock, Skeleton } from '../../components/states/States.jsx';
import { FormError } from '../../components/FormError.jsx';
import { OrderTimeline } from './OrderTimeline.jsx';
import { DeliveryTracking } from './DeliveryTracking.jsx';
import { RefundSection, SubstitutionSection, substitutionPreferenceLabel } from './OrderExtras.jsx';
import './Orders.css';

/**
 * One order — checklist 11.10, and the confirmation screen for 11.8.
 *
 * It doubles as "your order is placed" because that is what it is: a customer who
 * has just ordered wants the same facts as one checking on it an hour later, plus
 * a word of confirmation. A separate success screen would be the same content with
 * a different heading.
 */
export function OrderPage() {
  const { orderId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const justPlaced = Boolean(location.state?.justPlaced);

  const { data, loading, error, refetch, refreshing } = useApiQuery(
    () => endpoints.orders.get(orderId),
    [orderId],
  );

  const [cancelling, setCancelling] = useState(false);

  const order = data?.order ?? null;

  const cancel = useSubmit(
    async () => {
      await endpoints.orders.cancel(orderId, {});
      await refetch();
      setCancelling(false);
    },
  );

  const reorder = useSubmit(
    async () => {
      const { data: result } = await endpoints.orders.reorder(orderId);
      return result;
    },
    {
      // Checklist 11.11. Straight to the cart, because that is where the rebuilt
      // basket is — and if anything could not be added, the cart is where the
      // customer will deal with it.
      onSuccess: (result) => navigate(`/cart/${result.storeId}`),
    },
  );

  if (loading) return <OrderSkeleton />;

  if (error || !order) {
    return (
      <ErrorState
        error={error ?? { message: 'That order could not be loaded.' }}
        onRetry={error?.status === 404 ? undefined : refetch}
        title={error?.status === 404 ? 'That order is not here' : undefined}
      />
    );
  }

  const payment = paymentFor(order.paymentStatus);

  // Money has already left the customer's account, so cancelling has to say where
  // it goes. 'refunded' is excluded: that one has its own label already.
  const paidOnline = order.paymentStatus === 'paid';
  const meaning = meaningFor(order.status);

  return (
    <div className="stack">
      {justPlaced ? (
        <div className="notice notice--success" role="status">
          <strong>Order placed.</strong> {order.storeName} has it now.
        </div>
      ) : null}

      <header className="order__head">
        <div className="spread">
          <h1>{order.orderNumber}</h1>
          <span className={`status status--${toneFor(order.status)}`}>{order.statusLabel}</span>
        </div>
        <p className="muted">
          {order.storeName} · {formatWhen(order.placedAt)}
        </p>
        {meaning ? <p className="order__meaning">{meaning}</p> : null}
      </header>

      {/* The refund is the first thing they will look for after cancelling, so it
          stays on the order rather than only appearing in the confirmation. */}
      {/* The refund record, when there is one, says everything — amount, where it
          goes, how far along it is. The two notices below are for older orders. */}
      <RefundSection order={order} />
      <SubstitutionSection order={order} onChanged={refetch} />

      {!order.refund && order.status === 'cancelled' && paidOnline ? (
        <p className="notice notice--info">
          {formatPaise(order.totals.totalPaise)} will be refunded to the account you paid from.
          Banks usually take {REFUND_WORKING_DAYS} working days to show it.
        </p>
      ) : null}

      {!order.refund && order.status === 'cancelled' && order.paymentStatus === 'refunded' ? (
        <p className="notice notice--success">
          {formatPaise(order.totals.totalPaise)} has been refunded to the account you paid from.
        </p>
      ) : null}

      {order.cancellationReason ? (
        <p className="notice notice--warning">Reason given: {order.cancellationReason}</p>
      ) : null}

      {/* An unpaid online order is the one state the customer must act on. */}
      {order.status === 'pending_payment' ? (
        <div className="notice notice--warning stack">
          <span>This order is not confirmed until the payment goes through.</span>
          <Link to={`/payment/${order.id}`} className="btn btn--sm">
            Finish paying
          </Link>
        </div>
      ) : null}

      <section className="card stack" aria-labelledby="progress-heading">
        <h2 id="progress-heading" className="order__section-title">
          Progress
        </h2>
        <OrderTimeline timeline={order.timeline} status={order.status} />
      </section>

      <section className="card stack" aria-labelledby="items-heading">
        <h2 id="items-heading" className="order__section-title">
          {order.itemCount} {order.itemCount === 1 ? 'item' : 'items'}
        </h2>

        <ul className="order__items">
          {order.items.map((item) => (
            <li key={item.id}>
              <RemoteImage
                src={item.imageUrl}
                name={item.name}
                alt={item.name}
                ratio="1 / 1"
                className="order__item-image"
                rounded="var(--radius-sm)"
              />
              <span className="order__item-body">
                <span className="order__item-name">
                  {item.name}
                  {item.variantName ? <span className="muted"> · {item.variantName}</span> : null}
                </span>
                <span className="muted">
                  {item.quantity} × {formatPaise(item.unitPricePaise)}
                </span>
                {item.orderedQuantity > item.quantity ? (
                  <span className="order__item-short">
                    You ordered {item.orderedQuantity}; the shop only had {item.quantity}.
                  </span>
                ) : null}
              </span>
              <span className="numeric">{formatPaise(item.lineSubtotalPaise ?? item.lineTotalPaise)}</span>
            </li>
          ))}
        </ul>

        {order.unavailableItems?.length ? (
          <div className="notice order__unavailable" role="status">
            <p>
              <strong>Not available:</strong>{' '}
              {order.unavailableItems
                .map((item) => `${item.name}${item.variantName ? ` · ${item.variantName}` : ''} × ${item.orderedQuantity ?? item.quantity}`)
                .join(', ')}
              . It has been taken off your bill.
            </p>
          </div>
        ) : null}
        {order.itemsChangedAt && order.isCancellable ? (
          <p className="muted">
            The shop couldn't pack everything and went ahead with the rest. Don't want it like this? You can cancel the order below.
          </p>
        ) : null}

        <dl className="order__totals">
          <Row label="Subtotal">{formatPaise(order.totals.subtotalPaise)}</Row>
          {order.totals.discountPaise > 0 ? (
            <Row label={discountLabel(order.benefits)}>−{formatPaise(order.totals.discountPaise)}</Row>
          ) : null}
          {order.totals.taxPaise > 0 ? (
            <Row label="GST">{formatPaise(order.totals.taxPaise)}</Row>
          ) : null}
          {order.totals.deliveryFeePaise > 0 ? (
            <Row label="Delivery">{formatPaise(order.totals.deliveryFeePaise)}</Row>
          ) : null}
          <Row label="Total" strong>
            {formatPaise(order.totals.totalPaise)}
          </Row>
        </dl>

        {payment ? (
          <p className={`order__payment status status--${payment.tone}`}>{payment.label}</p>
        ) : null}
      </section>

      <Fulfilment order={order} />

      {order.fulfilmentMode === 'delivery' ? <DeliveryTracking orderId={order.id} onDelivered={refetch} /> : null}

      {order.coins?.earned ? (
        <p className="notice notice--success" role="status">
          This order earned you <strong>{order.coins.earned} CPSE coins</strong>
          {order.coins.reversed ? ` (${order.coins.reversed} taken back after a refund)` : ''}. <Link to="/coins">See your coins</Link>
        </p>
      ) : null}

      {order.coins?.used ? (
        <p className="muted">
          You used {order.coins.used} CPSE coins on this order ({formatPaise(order.coins.usedDiscountPaise)} off)
          {['cancelled', 'rejected'].includes(order.status) ? '. They are back in your wallet.' : '.'}
        </p>
      ) : null}

      {substitutionPreferenceLabel(order.substitutionPreference) ? (
        <p className="muted">If something is out of stock: {substitutionPreferenceLabel(order.substitutionPreference)}.</p>
      ) : null}

      {order.customerNote ? (
        <section className="card stack" aria-labelledby="note-heading">
          <h2 id="note-heading" className="order__section-title">
            Your note
          </h2>
          <p>{order.customerNote}</p>
        </section>
      ) : null}

      <div className="stack">
        <FormError error={cancel.error ?? reorder.error} />

        <Link to={`/orders/${order.id}/receipt`} className="btn btn--secondary btn--block">
          View receipt
        </Link>

        <Link to={`/messages/new?orderId=${order.id}`} className="btn btn--ghost btn--block">
          Message the shop about this order
        </Link>

        {/* Checklist 11.11 */}
        <button
          type="button"
          className="btn btn--secondary btn--block"
          onClick={() => reorder.submit()}
          disabled={reorder.pending}
        >
          {reorder.pending ? 'Rebuilding your cart…' : 'Order this again'}
        </button>

        {order.isCancellable ? (
          cancelling ? (
            <div className="notice notice--danger stack" role="alertdialog" aria-label="Cancel this order?">
              <p>Cancel {order.orderNumber}? The shop will be told.</p>
              {order.cancellation?.rule ? <p className="muted">{order.cancellation.rule}</p> : null}
              {order.cancellation?.refundMethod === 'khata_credit' ? (
                <p>{formatPaise(order.cancellation.refundOnCancelPaise)} will be credited back to your khata with this shop.</p>
              ) : paidOnline ? (
                <p>
                  You paid {formatPaise(order.totals.totalPaise)} online. It will be refunded to
                  the account you paid from, usually within {REFUND_WORKING_DAYS} working days.
                </p>
              ) : null}
              <div className="row">
                <button
                  type="button"
                  className="btn btn--danger btn--sm"
                  onClick={() => cancel.submit()}
                  disabled={cancel.pending}
                >
                  {cancel.pending ? 'Cancelling…' : 'Yes, cancel it'}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setCancelling(false)}
                  disabled={cancel.pending}
                >
                  Keep the order
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn--ghost btn--block"
              onClick={() => setCancelling(true)}
            >
              Cancel this order
            </button>
          )
        ) : null}

        <div className="row">
          <Link to="/orders" className="btn btn--ghost btn--sm">
            All orders
          </Link>
          {order.store?.slug ? (
            <Link to={`/store/${order.store.slug}`} className="btn btn--ghost btn--sm">
              Back to the shop
            </Link>
          ) : null}
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={refetch}
            disabled={refreshing}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Where it is going, or where to collect it.
 *
 * Both come from the order's own snapshot rather than the live store or address
 * (backend D11), so a deleted address or an edited shop cannot rewrite history.
 */
function Fulfilment({ order }) {
  const { fulfilment } = order;
  if (!fulfilment) return null;

  const delivery = fulfilment.mode === 'delivery';
  const target = delivery ? fulfilment.deliverTo ?? fulfilment.address : fulfilment.pickupFrom;
  if (!target) return null;

  return (
    <section className="card stack" aria-labelledby="fulfilment-heading">
      <h2 id="fulfilment-heading" className="order__section-title">
        {delivery ? 'Delivering to' : 'Collect from'}
      </h2>

      <address className="address__lines">
        {delivery ? <span>{target.recipientName}</span> : <span>{target.name}</span>}
        {[target.line1, target.addressLine1, target.line2, target.addressLine2, target.landmark]
          .filter(Boolean)
          .map((line) => (
            <span key={line}>{line}</span>
          ))}
        <span>{[target.city, target.state, target.postalCode].filter(Boolean).join(', ')}</span>
        {target.phone ? <span className="numeric muted">{target.phone}</span> : null}
      </address>

      {!delivery && target.phone ? (
        <a className="btn btn--secondary btn--sm" href={`tel:${target.phone}`}>
          Call the shop
        </a>
      ) : null}
    </section>
  );
}

/** Says where a discount came from: a coupon, points, or both. */
function discountLabel(benefits) {
  const parts = [];
  if (benefits?.couponCode) parts.push(`coupon ${benefits.couponCode}`);
  if (benefits?.loyaltyPointsRedeemed) parts.push(`${benefits.loyaltyPointsRedeemed} points`);
  return parts.length ? `Discount (${parts.join(' + ')})` : 'Discount';
}

function Row({ label, children, strong }) {
  return (
    <div className={`order__row${strong ? ' order__row--total' : ''}`}>
      <dt>{label}</dt>
      <dd className="numeric">{children}</dd>
    </div>
  );
}

function OrderSkeleton() {
  return (
    <LoadingBlock label="Loading your order">
      <div className="stack">
        <Skeleton width="55%" height="1.5rem" />
        <Skeleton width="35%" height="1rem" />
        <Skeleton height="10rem" radius="var(--radius-lg)" />
        <Skeleton height="12rem" radius="var(--radius-lg)" />
      </div>
    </LoadingBlock>
  );
}
