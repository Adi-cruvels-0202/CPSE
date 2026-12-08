import { useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '../../lib/endpoints.js';
import { useApiQuery } from '../../hooks/useApiQuery.js';
import { formatPaise } from '../../lib/money.js';
import { formatWhen } from '../../lib/orderStatus.js';
import { ErrorState, LoadingBlock, Skeleton } from '../../components/states/States.jsx';
import './Engage.css';

/**
 * CPSE coins (platform rewards, migration 0050): one wallet across every
 * shop, separate from each shop's own points. Shows what is usable, pending
 * (return window) and earned in total, how coins are earned, and a history of
 * every coin in and out.
 */

const PAGE = 20;

const dateOnly = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

function earnLine(p) {
  const parts = [];
  if (p.earnCoinsPer100 > 0) parts.push(`${p.earnCoinsPer100} coins for every ₹100 you spend`);
  if (p.firstOrderBonus > 0) parts.push(`${p.firstOrderBonus} bonus coins on your first order`);
  if (p.milestoneOrders && p.milestoneBonus > 0) parts.push(`${p.milestoneBonus} bonus coins on your ${p.milestoneOrders}th order`);
  return parts;
}

export function CoinsPage() {
  const query = useApiQuery(() => endpoints.rewards.mine(), []);
  const [page, setPage] = useState(1);
  const history = useApiQuery(() => endpoints.rewards.ledger({ page, limit: PAGE }), [page]);

  if (query.loading) return <LoadingBlock label="Loading your coins"><Skeleton height="10rem" radius="var(--radius-md)" /></LoadingBlock>;
  if (query.error || !query.data) return <ErrorState error={query.error ?? { message: 'Could not load your coins.' }} onRetry={query.refetch} />;

  const { wallet, programme } = query.data;
  const entries = history.data?.entries ?? [];
  const totalPages = history.meta?.totalPages ?? 1;
  const ways = earnLine(programme);

  return (
    <div className="stack">
      <header>
        <h1>CPSE coins</h1>
        <p className="muted">Earned on orders at any shop on CPSE. Separate from each shop's own <Link to="/points">points</Link>.</p>
      </header>

      <section className="card coins__card" aria-labelledby="coins-balance">
        <h2 id="coins-balance" className="sr-only">Your coins</h2>
        <div className="coins__balance">
          <span className="coins__amount numeric">{wallet.available}</span>
          <span className="muted">coins you can use · worth {formatPaise(wallet.availableValuePaise)}</span>
        </div>
        <dl className="engage__facts">
          <div><dt>Pending</dt><dd className="numeric">{wallet.pending}</dd></div>
          <div><dt>Earned in total</dt><dd className="numeric">{wallet.lifetimeEarned}</dd></div>
          <div><dt>Used</dt><dd className="numeric">{wallet.lifetimeRedeemed}</dd></div>
          <div><dt>Expired</dt><dd className="numeric">{wallet.lifetimeExpired}</dd></div>
        </dl>
        {wallet.pending > 0 && programme.pendingDays > 0 ? (
          <p className="muted">Pending coins become usable {programme.pendingDays} days after the order is completed.</p>
        ) : null}
        {wallet.expiringSoon ? (
          <p className="notice notice--warning" role="status">
            {wallet.expiringSoon.coins} coins expire on {dateOnly(wallet.expiringSoon.on)}.
          </p>
        ) : null}
        {wallet.redemptionSuspended ? (
          <p className="notice notice--danger" role="status">
            Using coins is paused on your account. You still earn them. Contact CPSE support if you think this is a mistake.
          </p>
        ) : null}
        {wallet.available < 0 ? (
          <p className="muted">Your balance is below zero because coins you had used were taken back after a refund. New coins bring it back up.</p>
        ) : null}
      </section>

      <section className="card stack" aria-labelledby="coins-how">
        <h2 id="coins-how" className="engage__title">How you earn</h2>
        {!programme.isActive ? (
          <p className="muted">CPSE coins are not being given out right now. Coins you already have are kept.</p>
        ) : (
          <ul className="coins__ways">
            {ways.map((line) => <li key={line}>{line}</li>)}
            <li>Coins are added when an order is completed; cancelled orders don't earn.</li>
            {programme.minOrderPaiseToEarn > 0 ? <li>On orders of {formatPaise(programme.minOrderPaiseToEarn)} or more.</li> : null}
            {programme.expiryDays ? <li>Coins expire {programme.expiryDays} days after they become usable.</li> : null}
            <li>100 coins are worth {formatPaise(programme.coinValuePaise * 100)}. Use them at checkout to pay for part of an order, at any shop that accepts them.</li>
            {programme.vouchersEnabled ? <li>Or swap them for <Link to="/vouchers">brand gift vouchers</Link>.</li> : null}
          </ul>
        )}
      </section>

      <section className="card stack" aria-labelledby="coins-history">
        <h2 id="coins-history" className="engage__title">History</h2>
        {history.loading ? <Skeleton height="6rem" radius="var(--radius-md)" /> : history.error ? (
          <ErrorState error={history.error} onRetry={history.refetch} />
        ) : entries.length === 0 ? (
          <p className="muted">No coins yet. Complete an order at any shop to start earning.</p>
        ) : (
          <ul className="coins__history">
            {entries.map((entry) => (
              <li key={entry.id}>
                <span className="coins__history-body">
                  <span>{entry.reason}</span>
                  <span className="muted">
                    {entry.store?.name ? `${entry.store.name} · ` : ''}
                    {entry.order?.orderNumber ? <Link to={`/orders/${entry.order.id}`}>{entry.order.orderNumber}</Link> : null}
                    {entry.order?.orderNumber ? ' · ' : ''}
                    {formatWhen(entry.at)}
                    {entry.pending && entry.availableAt ? ` · usable from ${dateOnly(entry.availableAt)}` : ''}
                  </span>
                </span>
                <span className={`numeric coins__change${entry.change > 0 ? ' is-in' : entry.change < 0 ? ' is-out' : ''}`}>
                  {entry.change > 0 ? `+${entry.change}` : entry.change < 0 ? `−${Math.abs(entry.change)}` : `${entry.coins} pending`}
                </span>
              </li>
            ))}
          </ul>
        )}
        {totalPages > 1 ? (
          <div className="row">
            <button type="button" className="btn btn--secondary btn--sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Newer</button>
            <span className="muted">Page {page} of {totalPages}</span>
            <button type="button" className="btn btn--secondary btn--sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Older</button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
