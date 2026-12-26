import { useRef, useState, type FormEvent } from 'react';
import { Link } from '@/merchant/router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { saleApi, storeApi } from '../../api/endpoints';
import { errorMessage } from '../../api/client';
import type { PaidBy, Sale } from '../../api/types';
import { useToast } from '../../hooks/useToast';
import { MethodPicker } from './PaymentStep';
import { METHOD_LABELS, PrintReceipt, Receipt, STATUS_LABELS, standingPayments } from './Receipt';
import { useActiveStore } from '../../hooks/useStore';
import { formatPaise, paiseToRupees, rupeesToPaise } from '../../lib/money';
import { EmptyState, NoStore, Pagination, Spinner, SubTabs, formatDateTime, newIdempotencyKey } from '../../components/common/ui';
import { IconTrendingUp, IconPlus, IconEye } from '../../components/icons/Icons';

/** Counter sales, newest first. Online orders are under Online orders. */
export default function SalesHistoryPage() {
  const { activeStoreId } = useActiveStore();
  const [page, setPage] = useState(1);
  const [show, setShow] = useState<'all' | 'due'>('all');
  const [openId, setOpenId] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['sales', activeStoreId, show, page],
    queryFn: () => saleApi.list(activeStoreId!, { page, limit: 20, ...(show === 'due' ? { due: true } : {}) }),
    enabled: !!activeStoreId,
  });

  if (!activeStoreId) return <NoStore title="Sales history" />;
  const sales = data?.data.sales ?? [];

  return (
    <div>
      <div className="page-header">
        <div><h1 className="page-title">Counter sales</h1><p className="page-subtitle">{data?.meta?.total ?? 0} sales</p></div>
        <Link to="/sales/new" className="btn btn-primary"><IconPlus size={16} /> New sale</Link>
      </div>

      <SubTabs value={show} onChange={(value) => { setShow(value); setPage(1); }} options={[{ value: 'all', label: 'All bills' }, { value: 'due', label: 'Balance to collect' }]} />

      {isLoading ? <Spinner large /> : sales.length === 0 && show === 'due' ? (
        <EmptyState icon={<IconTrendingUp size={32} />} title="Nothing to collect" description="Bills a customer paid only part of show up here." />
      ) : sales.length === 0 ? (
        <EmptyState
          icon={<IconTrendingUp size={32} />}
          title="No counter sales yet"
          description="Sales you ring up at the till show up here."
          action={<Link to="/sales/new" className="btn btn-primary">Make a sale</Link>}
        />
      ) : (
        <>
          <div className="table-container">
            <table className="table">
              <thead><tr><th>Invoice</th><th>When</th><th>Customer</th><th>Items</th><th>Paid by</th><th>Total</th><th>Balance</th><th style={{ width: 60 }}></th></tr></thead>
              <tbody>
                {sales.map((sale) => (
                  <tr key={sale.id}>
                    <td style={{ fontWeight: 'var(--font-semibold)' }}>{sale.invoiceNumber}</td>
                    <td style={{ fontSize: 'var(--text-xs)', whiteSpace: 'nowrap' }}>{formatDateTime(sale.createdAt)}</td>
                    <td>{[sale.customerName, sale.customerPhone].filter(Boolean).join(' · ') || '—'}</td>
                    <td>{sale.itemCount} {sale.itemCount === 1 ? 'item' : 'items'}</td>
                    <td><span className="badge badge-neutral">{sale.paymentMethod.toUpperCase()}</span></td>
                    <td style={{ fontWeight: 'var(--font-bold)', whiteSpace: 'nowrap' }}>{formatPaise(sale.totals.totalPaise)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{sale.payment.balancePaise > 0 ? <span className="badge badge-warning">{formatPaise(sale.payment.balancePaise)}</span> : '—'}</td>
                    <td><button className="btn btn-ghost btn-sm" onClick={() => setOpenId(sale.id)} aria-label={`Open ${sale.invoiceNumber}`}><IconEye size={14} /></button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination meta={data?.meta} onPage={setPage} />
        </>
      )}

      {openId && <SaleDetailModal storeId={activeStoreId} saleId={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}

function SaleDetailModal({ storeId, saleId, onClose }: { storeId: string; saleId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  // Always asked for again: a balance from memory could be paid twice.
  const { data, isLoading, fetchStatus, error, refetch } = useQuery({ queryKey: ['sale', storeId, saleId], queryFn: () => saleApi.get(storeId, saleId), staleTime: 0 });
  const { data: storeData } = useQuery({ queryKey: ['store', storeId], queryFn: () => storeApi.get(storeId) });
  const sale = data?.sale;
  const saved = (updated: Sale, message: string) => {
    queryClient.setQueryData(['sale', storeId, saleId], { sale: updated });
    for (const name of ['sales', 'analytics', 'dashboard']) queryClient.invalidateQueries({ queryKey: [name, storeId] });
    showToast(message, 'success');
  };
  const undo = useMutation({
    networkMode: 'always',
    mutationFn: (paymentId: string) => saleApi.undoPayment(storeId, saleId, paymentId),
    onSuccess: (result) => saved(result.sale, 'Payment undone. The amount is owed again.'),
    onError: async (err) => { showToast(errorMessage(err), 'error'); await refetch(); },
  });

  return (
    <div className="dialog-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog-content" role="dialog" aria-modal="true" aria-labelledby="sale-title">
        <div className="dialog-header"><h2 className="dialog-title" id="sale-title">Invoice {sale?.invoiceNumber ?? ''}</h2></div>
        <div className="dialog-body">
          {error ? <p role="alert">{errorMessage(error)}</p> : isLoading || !sale || !storeData ? <Spinner /> : (
            <div className="stack">
              <Receipt sale={sale} store={storeData.store} />
              <PrintReceipt sale={sale} store={storeData.store} />
              {(sale.payments?.length ?? 0) > 0 && (
                <ul className="tiny" aria-label="Payments received">
                  {sale.payments!.map((p) => (
                    <li key={p.id}>
                      {formatDateTime(p.at)} · {formatPaise(p.amountPaise)} · {METHOD_LABELS[p.paymentMethod]}{p.reversesId && ' · undone'}{' '}
                      {standingPayments(sale).includes(p) && (
                        <button type="button" className="cart-item-remove" disabled={undo.isPending}
                          onClick={() => { if (window.confirm(`Undo the payment of ${formatPaise(p.amountPaise)}? The customer will owe it again.${sale.customerPhone ? '' : ' This bill has no mobile number, so note down who owes it.'}`)) undo.mutate(p.id); }}>Undo</button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {sale.payment.balancePaise > 0 && <CollectBalance key={sale.payment.balancePaise} storeId={storeId} sale={sale} checking={fetchStatus !== 'idle'} onPaid={saved} onFailed={refetch} />}
            </div>
          )}
        </div>
        <div className="dialog-footer"><button className="btn btn-secondary" onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}

/** The customer came back to pay the rest, or some of it. */
function CollectBalance({ storeId, sale, checking, onPaid, onFailed }: {
  storeId: string; sale: Sale; checking: boolean; onPaid: (sale: Sale, message: string) => void; onFailed: () => Promise<unknown>;
}) {
  const { showToast } = useToast();
  const [amount, setAmount] = useState(paiseToRupees(sale.payment.balancePaise));
  const [method, setMethod] = useState<PaidBy>('cash');
  // One key per payment: pressing the button again after a lost answer pays once.
  const key = useRef(newIdempotencyKey());
  const paise = rupeesToPaise(amount);
  const ok = paise !== null && !Number.isNaN(paise) && paise > 0 && paise <= sale.payment.balancePaise;
  const pay = useMutation({
    // Offline it fails at once; a payment is never queued and sent later, unseen.
    networkMode: 'always',
    mutationFn: () => saleApi.pay(storeId, sale.id, { amountPaise: paise!, paymentMethod: method }, key.current),
    onSuccess: (result) => onPaid(result.sale, `Payment recorded. ${STATUS_LABELS[result.sale.payment.status]}.`),
    // It may have been saved with only the answer lost: the button waits for the bill's real balance.
    onError: async (err) => { showToast(errorMessage(err), 'error'); await onFailed(); },
  });
  return (
    <form className="stack" onSubmit={(e: FormEvent) => { e.preventDefault(); if (ok && !pay.isPending && !checking) pay.mutate(); }}>
      <h3 style={{ fontSize: 'var(--text-base)' }}>Collect the balance</h3>
      <div className="input-wrapper">
        <label className="input-label" htmlFor="collect-amount">Amount received (₹)</label>
        <input id="collect-amount" className="input-field" inputMode="decimal" value={amount} disabled={pay.isPending}
          onChange={(e) => { setAmount(e.target.value); key.current = newIdempotencyKey(); }} />
      </div>
      <MethodPicker value={method} onChange={(value) => { setMethod(value); key.current = newIdempotencyKey(); }} />
      {!ok && <p className="input-helper">Enter an amount up to {formatPaise(sale.payment.balancePaise)}.</p>}
      <button type="submit" className="btn btn-primary" disabled={!ok || pay.isPending || checking}>{pay.isPending ? 'Saving…' : 'Record payment'}</button>
    </form>
  );
}
