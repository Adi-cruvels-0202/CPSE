import { useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '../../lib/endpoints.js';
import { useApiQuery } from '../../hooks/useApiQuery.js';
import { formatPaise } from '../../lib/money.js';
import { ErrorState, LoadingBlock, Skeleton } from '../../components/states/States.jsx';
import './Engage.css';

/**
 * Refer a friend (migration 0055): your code and link to share, the friends
 * who joined with it, and — for a new customer — a place to enter a friend's
 * code before their first order. Both get CPSE coins when the friend's first
 * order is completed.
 */

const STATUS = { pending: 'Waiting for their first order', rewarded: 'Coins added', rejected: 'Not eligible' };

export function ReferPage() {
  const query = useApiQuery(() => endpoints.referral.mine(), []);
  const [copied, setCopied] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  if (query.loading) return <LoadingBlock label="Loading"><Skeleton height="10rem" radius="var(--radius-md)" /></LoadingBlock>;
  if (query.error || !query.data) return <ErrorState error={query.error ?? { message: 'Could not load your referrals.' }} onRetry={query.refetch} />;

  const r = query.data;
  const share = async () => {
    const text = `Shop from local stores on CPSE. Join with my code ${r.code} and we both get CPSE coins: ${r.shareUrl}`;
    try {
      if (navigator.share) {
        await navigator.share({ title: 'Join me on CPSE', text, url: r.shareUrl });
        return;
      }
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const apply = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await endpoints.referral.apply(code.trim());
      setCode('');
      query.refetch();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <header>
        <h1>Refer a friend</h1>
        <p className="muted">
          {r.enabled
            ? `When a friend joins with your code and completes their first order${r.minOrderPaise ? ` of ${formatPaise(r.minOrderPaise)} or more` : ''}, you get ${r.referrerBonus} CPSE coins and they get ${r.refereeBonus}.`
            : 'Referrals are not running right now. Your code still works when they start again.'}
        </p>
      </header>

      <section className="card stack" aria-labelledby="refer-code">
        <h2 id="refer-code" className="engage__title">Your code</h2>
        <p className="vouchers__code" aria-label="Your referral code">{r.code}</p>
        <div className="row">
          <button type="button" className="btn btn--primary" onClick={share}>{copied ? 'Copied — paste it to a friend' : 'Share your code'}</button>
        </div>
        <p className="muted" style={{ margin: 0 }}>Coins are added after the friend's order is completed, and become usable after the usual return window. See them in <Link to="/coins">CPSE coins</Link>.</p>
      </section>

      {r.canEnterCode ? (
        <form className="card stack" onSubmit={apply} aria-labelledby="refer-enter">
          <h2 id="refer-enter" className="engage__title">Got a friend's code?</h2>
          <p className="muted" style={{ margin: 0 }}>Enter it before your first order.</p>
          <div className="inline-form">
            <input className="field__input" aria-label="Friend's code" value={code} maxLength={12} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="ABCD2345" />
            <button type="submit" className="btn btn--secondary btn--sm" disabled={busy || code.trim().length < 6}>Use code</button>
          </div>
          {error ? <p className="notice notice--danger" role="alert">{error.message}</p> : null}
        </form>
      ) : r.referredBy ? (
        <p className="card muted">You joined with a friend's code — {STATUS[r.referredBy.status]?.toLowerCase() ?? r.referredBy.status}.</p>
      ) : null}

      <section className="card stack" aria-labelledby="refer-friends">
        <h2 id="refer-friends" className="engage__title">Friends who joined</h2>
        {r.invited.length === 0 ? <p className="muted">Nobody yet. Share your code to start.</p> : (
          <ul className="coins__history">
            {r.invited.map((f) => (
              <li key={f.id}>
                <span>{f.name}</span>
                <span className="muted">{STATUS[f.status] ?? f.status}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
