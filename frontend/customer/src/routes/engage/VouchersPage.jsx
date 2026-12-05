import { useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '../../lib/endpoints.js';
import { useApiQuery } from '../../hooks/useApiQuery.js';
import { formatPaise } from '../../lib/money.js';
import { formatWhen } from '../../lib/orderStatus.js';
import { ErrorState, LoadingBlock, Skeleton } from '../../components/states/States.jsx';
import './Engage.css';

/**
 * Brand gift vouchers bought with CPSE coins (migration 0053). The coins come
 * off when the voucher is ordered; if the brand cannot issue it they come
 * back. A purchase keeps one request key across retries, so a double tap or
 * a dropped connection never buys twice.
 */

const newKey = () => globalThis.crypto?.randomUUID?.() ?? `voucher-${Date.now()}-${Math.random()}`;

const dateOnly = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

function VoucherCode({ voucher }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(voucher.code);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="stack" style={{ gap: '0.35rem' }}>
      <span className="vouchers__code" aria-label="Voucher code">{voucher.code}</span>
      {voucher.pin ? <span className="muted">PIN <strong className="numeric">{voucher.pin}</strong></span> : null}
      {voucher.validUntil ? <span className="muted">Use by {dateOnly(voucher.validUntil)}</span> : null}
      <div>
        <button type="button" className="btn btn--secondary btn--sm" onClick={copy}>{copied ? 'Copied' : 'Copy code'}</button>
      </div>
    </div>
  );
}

export function VouchersPage() {
  const catalogue = useApiQuery(() => endpoints.vouchers.catalogue(), []);
  const mine = useApiQuery(() => endpoints.vouchers.mine({ limit: 20 }), []);
  const [choice, setChoice] = useState(null); // { brand, option, key }
  const [buying, setBuying] = useState(false);
  const [error, setError] = useState(null);
  const [justBought, setJustBought] = useState(null);

  if (catalogue.loading) return <LoadingBlock label="Loading vouchers"><Skeleton height="10rem" radius="var(--radius-md)" /></LoadingBlock>;
  if (catalogue.error || !catalogue.data) return <ErrorState error={catalogue.error ?? { message: 'Could not load vouchers.' }} onRetry={catalogue.refetch} />;

  const { vouchersEnabled, availableCoins, redemptionSuspended, brands } = catalogue.data;
  const vouchers = mine.data?.vouchers ?? [];

  const confirm = async () => {
    if (!choice || buying) return;
    setBuying(true);
    setError(null);
    try {
      const { data } = await endpoints.vouchers.buy({ brandId: choice.brand.id, valuePaise: choice.option.valuePaise }, choice.key);
      setJustBought(data.voucher);
      setChoice(null);
      catalogue.refetch();
      mine.refetch();
    } catch (cause) {
      setError(cause);
      // A definite refusal: the next try is a new purchase. A network error
      // keeps the key, so trying again cannot buy twice.
      if (cause?.status && cause.status < 500) setChoice((c) => (c ? { ...c, key: newKey() } : c));
    } finally {
      setBuying(false);
    }
  };

  const refresh = async (voucher) => {
    try {
      const { data } = await endpoints.vouchers.one(voucher.id);
      if (justBought?.id === voucher.id) setJustBought(data.voucher);
      mine.refetch();
      catalogue.refetch();
    } catch (cause) {
      setError(cause);
    }
  };

  return (
    <div className="stack">
      <header>
        <h1>Brand vouchers</h1>
        <p className="muted">
          Swap your <Link to="/coins">CPSE coins</Link> for gift vouchers. You have <strong className="numeric">{availableCoins}</strong> coins.
        </p>
      </header>

      {justBought ? (
        <section className={`card stack notice ${justBought.status === 'failed' ? 'notice--danger' : 'notice--success'}`} role="status" aria-live="polite">
          {justBought.status === 'issued' ? (
            <>
              <strong>Your {justBought.brand.name} voucher worth {formatPaise(justBought.valuePaise)} is ready.</strong>
              <VoucherCode voucher={justBought} />
            </>
          ) : justBought.status === 'issuing' ? (
            <>
              <strong>{justBought.brand.name} is still issuing your voucher.</strong>
              <span>Your coins are held, not lost. It usually takes a minute; it also appears below when ready.</span>
              <div><button type="button" className="btn btn--secondary btn--sm" onClick={() => refresh(justBought)}>Check again</button></div>
            </>
          ) : (
            <strong>{justBought.failureReason}</strong>
          )}
        </section>
      ) : null}

      {!vouchersEnabled ? (
        <p className="card muted">Vouchers are not available right now. Your coins are kept, and you can still use them at checkout.</p>
      ) : redemptionSuspended ? (
        <p className="notice notice--danger">Using coins is paused on your account. Contact CPSE support if you think this is a mistake.</p>
      ) : brands.length === 0 ? (
        <p className="card muted">No vouchers on offer yet. Check back soon.</p>
      ) : (
        <ul className="vouchers__grid" aria-label="Vouchers you can get">
          {brands.map((brand) => (
            <li key={brand.id} className="card vouchers__brand">
              <h2 className="engage__title">{brand.name}</h2>
              {brand.category ? <span className="muted">{brand.category}</span> : null}
              {brand.description ? <p className="muted" style={{ margin: 0 }}>{brand.description}</p> : null}
              <div className="vouchers__options">
                {brand.options.map((option) => (
                  <button
                    key={option.valuePaise}
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={buying || option.coins > availableCoins}
                    onClick={() => { setError(null); setChoice({ brand, option, key: newKey() }); }}
                    aria-label={`${brand.name} ${formatPaise(option.valuePaise)} for ${option.coins} coins`}
                  >
                    {formatPaise(option.valuePaise)} · {option.coins} coins
                  </button>
                ))}
              </div>
              {brand.terms ? <details><summary className="muted">Terms</summary><p className="muted">{brand.terms}</p></details> : null}
            </li>
          ))}
        </ul>
      )}

      {choice ? (
        <section className="card stack" role="dialog" aria-modal="false" aria-labelledby="voucher-confirm">
          <h2 id="voucher-confirm" className="engage__title">
            Get a {choice.brand.name} voucher worth {formatPaise(choice.option.valuePaise)}?
          </h2>
          <p className="muted" style={{ margin: 0 }}>
            {choice.option.coins} coins will be used ({availableCoins - choice.option.coins} left). Once the voucher is issued the coins cannot be returned.
          </p>
          {error ? <p className="notice notice--danger" role="alert">{error.message}</p> : null}
          <div className="row">
            <button type="button" className="btn btn--primary" onClick={confirm} disabled={buying}>
              {buying ? 'Getting your voucher…' : `Use ${choice.option.coins} coins`}
            </button>
            <button type="button" className="btn btn--ghost" onClick={() => setChoice(null)} disabled={buying}>Cancel</button>
          </div>
        </section>
      ) : error ? (
        <p className="notice notice--danger" role="alert">{error.message}</p>
      ) : null}

      <section className="card stack" aria-labelledby="my-vouchers">
        <h2 id="my-vouchers" className="engage__title">Your vouchers</h2>
        {mine.loading ? <Skeleton height="5rem" radius="var(--radius-md)" /> : mine.error ? (
          <ErrorState error={mine.error} onRetry={mine.refetch} />
        ) : vouchers.length === 0 ? (
          <p className="muted">None yet.</p>
        ) : (
          <ul className="coins__history">
            {vouchers.map((voucher) => (
              <li key={voucher.id}>
                <span className="coins__history-body">
                  <span><strong>{voucher.brand.name}</strong> · {formatPaise(voucher.valuePaise)}</span>
                  <span className="muted">{voucher.coins} coins · {formatWhen(voucher.createdAt)}</span>
                  {voucher.status === 'issued' ? <VoucherCode voucher={voucher} /> : null}
                  {voucher.status === 'issuing' ? (
                    <span className="muted">
                      Being issued; your coins are held. <button type="button" className="btn btn--ghost btn--sm" onClick={() => refresh(voucher)}>Check again</button>
                    </span>
                  ) : null}
                  {voucher.status === 'failed' ? <span className="muted">{voucher.failureReason}</span> : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
