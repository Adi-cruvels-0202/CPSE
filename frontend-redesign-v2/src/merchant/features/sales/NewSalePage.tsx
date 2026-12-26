import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@/merchant/router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { productApi, saleApi, categoryApi, storeApi } from '../../api/endpoints';
import { catalogueOpsApi, intelligenceApi } from '../../api/ops';
import { CameraScanner, canScanWithCamera } from './CameraScanner';
import { PaymentStep, type PaymentDetails } from './PaymentStep';
import { PrintReceipt, Receipt, STATUS_LABELS } from './Receipt';
import { CataloguePicker, SellableRows, searchSellables, type Sellable } from './CataloguePicker';
import { TypedItemModal } from './TypedItemModal';
import { VoiceBillButton } from './VoiceBillButton';
import { matchSpoken, parseSpoken } from './voiceBill';
import { CreateProductModal } from '../products/ProductsPage';
import { ApiError, errorMessage } from '../../api/client';
import { useLiveStock } from '../../hooks/useLiveStock';
import type { Product, Sale } from '../../api/types';
import { useActiveStore } from '../../hooks/useStore';
import { useToast } from '../../hooks/useToast';
import { formatPaise, rupeesToPaise, taxFor } from '../../lib/money';
import { NoStore } from '../../components/common/ui';
import { IconSearch, IconMinus, IconPlus, IconX, IconStore, IconCheck, IconScanBarcode } from '../../components/icons/Icons';

/**
 * The till: a walk-in customer, paid on the spot. The total shown while
 * building the bill uses the same tax rounding as the server, but the server
 * prices the sale itself and its numbers are the ones on the receipt. It sells
 * only what is available — stock held for online orders is never touched.
 * The steps: scan (or tap, say, type) the items, check the bill, take the
 * payment, print the receipt.
 */

interface Line extends Sellable {
  quantity: number;
  /** Name and price typed at the till; there is no product behind it. */
  typed?: boolean;
}

const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `sale-${Date.now()}-${Math.random().toString(36).slice(2)}`);

export default function NewSalePage() {
  const { activeStoreId } = useActiveStore();
  const { showToast } = useToast();
  const queryClient = useQueryClient();

  const [cart, setCart] = useState<Line[]>([]);
  const [search, setSearch] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const [paying, setPaying] = useState(false);
  // The typed-in item form: open with the name it starts from.
  const [typing, setTyping] = useState<{ name: string } | null>(null);
  const [lastScanned, setLastScanned] = useState<string | null>(null);
  const [discount, setDiscount] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [done, setDone] = useState<Sale | null>(null);
  const [scanning, setScanning] = useState(false);
  const [identifying, setIdentifying] = useState(false);
  // A scanned code no product has yet: offered as a new product, right here.
  const [unknownCode, setUnknownCode] = useState<string | null>(null);
  // What the CPSE product library knows about that code, if anything.
  const [knownAs, setKnownAs] = useState<string | null>(null);
  const [addingCode, setAddingCode] = useState<string | null>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  // One key per bill: a retried "Charge" after a timeout returns the same sale.
  const idempotencyKey = useRef(newKey());

  const { data: cats } = useQuery({ queryKey: ['categories', activeStoreId], queryFn: () => categoryApi.list(activeStoreId!), enabled: !!activeStoreId });
  // Loaded now, so the receipt is ready the moment the sale is.
  const { data: storeData } = useQuery({ queryKey: ['store', activeStoreId], queryFn: () => storeApi.get(activeStoreId!), enabled: !!activeStoreId });
  const refreshStock = useLiveStock(activeStoreId);
  const { data: products } = useQuery({ queryKey: ['products', activeStoreId, 'all'], queryFn: () => productApi.all(activeStoreId!), enabled: !!activeStoreId });

  const sellables = useMemo<Sellable[]>(
    () =>
      (products ?? [])
        .filter((product) => product.isActive)
        .flatMap((product) =>
          product.variants
            .filter((variant) => variant.isActive)
            .map((variant) => ({
              variantId: variant.id,
              productName: product.name,
              variantName: variant.name === 'Default' ? null : variant.name,
              sku: variant.sku,
              barcode: variant.barcode ?? null,
              categoryId: product.categoryId,
              imageUrl: product.images[0]?.url ?? null,
              pricePaise: variant.pricePaise,
              taxPercent: product.taxPercent,
              available: product.trackInventory ? variant.availableQuantity : null,
            })),
        ),
    [products],
  );

  const found = useMemo(() => searchSellables(sellables, search), [sellables, search]);
  // Stock as it is now, not as it was when the line was added.
  const stockNow = useMemo(() => new Map(sellables.map((item) => [item.variantId, item.available])), [sellables]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'k') {
        event.preventDefault();
        document.getElementById('pos-search')?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  if (!activeStoreId) return <NoStore title="Counter sale" />;

  const inBill = (variantId: string) => cart.find((line) => line.variantId === variantId)?.quantity ?? 0;
  const limit = (line: Sellable) => (stockNow.has(line.variantId) ? stockNow.get(line.variantId) : line.available) ?? 10_000;
  const add = (item: Sellable, count = 1) =>
    setCart((current) => {
      const existing = current.find((line) => line.variantId === item.variantId);
      if (existing) return current.map((line) => (line.variantId === item.variantId ? { ...line, quantity: Math.min(line.quantity + count, limit(line)) } : line));
      return [...current, { ...item, quantity: Math.min(count, limit(item)) }];
    });
  const addTyped = ({ name, pricePaise, quantity }: { name: string; pricePaise: number; quantity: number }) => {
    setTyping(null);
    setUnknownCode(null);
    setCart((current) => [...current, {
      variantId: `typed-${newKey()}`, productName: name, variantName: null, sku: null, barcode: null, categoryId: null, imageUrl: null,
      pricePaise, taxPercent: 0, available: null, quantity, typed: true,
    }]);
  };
  const setQuantity = (variantId: string, quantity: number) =>
    setCart((current) =>
      quantity <= 0
        ? current.filter((line) => line.variantId !== variantId)
        : current.map((line) => (line.variantId === variantId ? { ...line, quantity: Math.min(quantity, Math.max(limit(line), 1)) } : line)),
    );

  /**
   * Enter in the search box — what a barcode scanner sends after the code.
   * An exact barcode or SKU adds that item; otherwise a single match does.
   * A code not in the loaded list is looked up on the server, which also
   * catches products added since this page opened.
   */
  const toSellable = (product: Product, variant: Product['variants'][number]): Sellable => ({
    variantId: variant.id, productName: product.name, variantName: variant.name === 'Default' ? null : variant.name, sku: variant.sku,
    barcode: variant.barcode ?? null, categoryId: product.categoryId, imageUrl: product.images[0]?.url ?? null, pricePaise: variant.pricePaise,
    taxPercent: product.taxPercent, available: product.trackInventory ? variant.availableQuantity : null,
  });
  /** Into the bill — unless there is none left to sell. */
  const addScanned = (item: Sellable) => {
    if (item.available !== null && item.available <= 0) {
      showToast(`${item.productName}${item.variantName ? ` (${item.variantName})` : ''} is out of stock.`, 'error');
      return false;
    }
    const already = inBill(item.variantId);
    if (item.available !== null && already >= item.available) {
      showToast(`Only ${item.available} of ${item.productName} left, and all are in this bill.`, 'error');
      return false;
    }
    add(item);
    setLastScanned(`${item.productName}${item.variantName ? ` (${item.variantName})` : ''} — ${formatPaise(item.pricePaise)}`);
    return true;
  };
  const scan = async (scanned?: string) => {
    const code = (scanned ?? search).trim();
    if (!code) return;
    setUnknownCode(null);
    const exact = sellables.find((item) => item.barcode === code || item.sku?.toLowerCase() === code.toLowerCase());
    // Only a typed search may take the single match: a scanned code is exact or unknown.
    const pick = exact ?? (scanned === undefined && found.length === 1 ? found[0] : null);
    if (pick) {
      addScanned(pick);
      setSearch('');
      return;
    }
    try {
      const { product, variant } = await catalogueOpsApi.lookup(activeStoreId, { barcode: code });
      if (!product.isActive || !variant.isActive) {
        showToast(`${product.name} is not available for sale.`, 'error');
        return;
      }
      addScanned(toSellable(product, variant));
      setSearch('');
    } catch (err) {
      // A barcode nobody has yet: a new pack on the shelf. Offer to add it.
      if (err instanceof ApiError && err.status === 404 && /^[0-9A-Za-z-]{4,}$/.test(code)) {
        setScanning(false);
        setUnknownCode(code);
        setKnownAs(null);
        setSearch('');
        catalogueOpsApi.barcodeLibrary(activeStoreId, code)
          .then(({ library }) => {
            if (library.found && library.suggestion) setKnownAs(`${library.suggestion.name}${library.suggestion.optionName ? ` (${library.suggestion.optionName})` : ''}`);
          })
          .catch(() => undefined);
      } else showToast(errorMessage(err, `Nothing matches ${code}.`), 'error');
    }
  };

  /** The product just created from a scanned code: refresh the till, then sell it. */
  const created = (product: Product) => {
    const code = addingCode;
    setAddingCode(null);
    setUnknownCode(null);
    queryClient.invalidateQueries({ queryKey: ['products', activeStoreId] });
    const variant = product.variants.find((v) => v.barcode === code) ?? product.variants[0];
    if (!variant) return;
    if (addScanned(toSellable(product, variant))) showToast(`${product.name} saved and added to the bill.`, 'success');
    else showToast(`${product.name} saved. It has no stock yet — receive stock (or add opening stock) to sell it.`, 'info');
  };

  /**
   * Roadmap Phase D "Product recognition" at the counter: a photo of an item
   * with no readable barcode. A confident match of one size is added; a match
   * of several sizes fills the search so the right one can be tapped.
   */
  const identify = async (file: File) => {
    setIdentifying(true);
    try {
      const { recognition } = await intelligenceApi.recognize(activeStoreId, file);
      const item = recognition.match?.variantId ? sellables.find((s) => s.variantId === recognition.match!.variantId) : null;
      if (!recognition.identified) showToast(recognition.note, 'error');
      else if (item && !(item.available !== null && item.available <= 0)) {
        add(item);
        showToast(`Added ${recognition.match!.name} — check it is the right item.`, 'success');
      } else if (recognition.match) {
        if (item) showToast(`${recognition.match.name} is out of stock.`, 'error');
        setSearch(recognition.match.name.replace(/\s*\(.*\)$/, ''));
      }
      else showToast(`${recognition.read.name ?? 'That item'} is not in your products.`, 'error');
    } catch (err) {
      showToast(errorMessage(err), 'error');
    } finally {
      setIdentifying(false);
    }
  };

  /** Voice bill: each item heard is added when it can only mean one product; the rest are named, never guessed. */
  const heard = (text: string) => {
    const items = parseSpoken(text);
    const added: string[] = [];
    const missed: string[] = [];
    for (const { name, quantity } of items) {
      const matches = matchSpoken(name, sellables);
      if (matches.length !== 1) { missed.push(name); continue; }
      const [item] = matches;
      const already = inBill(item.variantId);
      if (item.available !== null && already + quantity > item.available) {
        showToast(`Only ${item.available} of ${item.productName} left.`, 'error');
        continue;
      }
      add(item, quantity);
      added.push(`${quantity} × ${item.productName}`);
    }
    if (added.length) showToast(`Added ${added.join(', ')}. Check the bill.`, 'success');
    if (missed.length) {
      setSearch(missed[0]);
      showToast(`Pick or type in: ${missed.join(', ')}.`, 'info');
    } else if (items.length === 0) showToast('No items were heard. Try “two Parle-G, one milk”.', 'info');
  };

  const subtotal = cart.reduce((sum, line) => sum + line.pricePaise * line.quantity, 0);
  const tax = cart.reduce((sum, line) => sum + taxFor(line.pricePaise * line.quantity, line.taxPercent), 0);
  const discountPaise = rupeesToPaise(discount) ?? 0;
  const discountInvalid = Number.isNaN(discountPaise) || discountPaise > subtotal + tax;
  const total = subtotal + tax - (Number.isNaN(discountPaise) ? 0 : discountPaise);

  const reset = () => {
    setCart([]);
    setPaying(false);
    setLastScanned(null);
    setDiscount('');
    setDone(null);
    idempotencyKey.current = newKey();
  };

  const charge = async (details: PaymentDetails) => {
    if (cart.length === 0 || discountInvalid) return;
    setIsSubmitting(true);
    try {
      const { sale } = await saleApi.create(
        activeStoreId,
        {
          items: cart.map((line) => (line.typed
            ? { name: line.productName, pricePaise: line.pricePaise, quantity: line.quantity }
            : { variantId: line.variantId, quantity: line.quantity })),
          ...details,
          discountPaise,
          // Checked by the server, never used as a price.
          expectedTotalPaise: total,
        },
        idempotencyKey.current,
      );
      setPaying(false);
      setDone(sale);
      queryClient.invalidateQueries({ queryKey: ['analytics', activeStoreId] });
      void refreshStock();
      queryClient.invalidateQueries({ queryKey: ['dashboard', activeStoreId] });
      queryClient.invalidateQueries({ queryKey: ['sales', activeStoreId] });
    } catch (err) {
      showToast(errorMessage(err, 'The sale did not go through.'), 'error');
      if (err instanceof ApiError && err.code === 'TOTAL_CHANGED') {
        // Back to the bill with today's prices, before any money is taken.
        setPaying(false);
        const fresh = await productApi.all(activeStoreId).catch(() => null);
        const price = new Map(fresh?.flatMap((p) => p.variants.map((v) => [v.id, { pricePaise: v.pricePaise, taxPercent: p.taxPercent }] as const)));
        setCart((current) => current.map((line) => ({ ...line, ...price.get(line.variantId) })));
      }
      if (err instanceof ApiError && err.code === 'BILL_ALREADY_SAVED') {
        // An earlier try did go through; show that bill rather than make a second one.
        const saved = await saleApi.get(activeStoreId, err.details.saleId).catch(() => null);
        if (saved) { setPaying(false); setDone(saved.sale); }
      }
      // The stock numbers on the tiles may be out of date; fetch them again.
      queryClient.invalidateQueries({ queryKey: ['products', activeStoreId] });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (done) {
    return (
      <div className="sale-done">
        <div className="sale-done__head" role="status">
          <div className="sale-success-icon"><IconCheck size={32} /></div>
          <h1 className="heading-3">{STATUS_LABELS[done.payment.status]} — {done.invoiceNumber}</h1>
          <p>
            Total <strong>{formatPaise(done.totals.totalPaise)}</strong>
            {done.payment.balancePaise > 0 && <> · balance <strong>{formatPaise(done.payment.balancePaise)}</strong></>}
          </p>
        </div>
        {storeData && <Receipt sale={done} store={storeData.store} />}
        {storeData && <PrintReceipt sale={done} store={storeData.store} />}
        <div className="receipt-actions">
          <Link className="btn btn-secondary" to="/sales">Sales history</Link>
          <button type="button" className="btn btn-primary" onClick={reset} autoFocus>Next customer</button>
        </div>
      </div>
    );
  }

  return (
    <div className="sale-layout sale-layout--bill">
      <h1 className="sr-only">New counter sale</h1>
      {addingCode && (
        <CreateProductModal storeId={activeStoreId} categories={cats?.categories ?? []} initialBarcode={addingCode}
          onClose={() => setAddingCode(null)} onCreated={created} />
      )}
      {typing && <TypedItemModal initialName={typing.name} onClose={() => setTyping(null)} onAdd={addTyped} />}
      {browsing && <CataloguePicker items={sellables} categories={cats?.categories ?? []} inBill={inBill} onAdd={add} onClose={() => setBrowsing(false)} />}
      {paying && <PaymentStep totalPaise={Math.max(total, 0)} busy={isSubmitting} onBack={() => setPaying(false)} onComplete={charge} />}
      {scanning && (
        <CameraScanner continuous onClose={() => setScanning(false)} onCode={(code) => scan(code)}>
          <p role="status">
            {lastScanned && <>Added {lastScanned}<br /></>}
            <strong>{cart.reduce((sum, line) => sum + line.quantity, 0)} items · {formatPaise(Math.max(total, 0))}</strong>
          </p>
        </CameraScanner>
      )}
      <div className="sale-products-zone">
        <div className="sale-products-header">
          <div className={`sale-search-bar${canScanWithCamera() ? ' has-camera' : ''}`}>
            <IconSearch size={18} className="search-input-icon" />
            <input id="pos-search" aria-label="Search products" className="input-field" placeholder="Search, or scan a barcode…" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); scan(); } }} autoFocus style={{ width: '100%' }} />
            {!search && <div className="sale-search-shortcut">⌘K</div>}
            {search && <button className="sale-search-clear" onClick={() => setSearch('')} aria-label="Clear search"><IconX size={14} /></button>}
            {canScanWithCamera() && <button type="button" className="btn btn-ghost btn-sm sale-search-camera" onClick={() => { setLastScanned(null); setScanning(true); }} aria-label="Scan with camera" title="Scan a barcode with the camera"><IconScanBarcode size={20} /></button>}
          </div>
          {unknownCode && (
            <div className="alert-strip alert-strip-warning sale-unknown" role="alert">
              {knownAs
                ? <span><strong>{knownAs}</strong> isn't in your products yet — CPSE already knows it, so only your price and stock are left to enter.</span>
                : <span><strong className="mono">{unknownCode}</strong> isn't on any of your products yet.</span>}
              <span className="sale-unknown__actions">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setAddingCode(unknownCode)}>{knownAs ? 'Add to my products' : 'Add as new product'}</button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setTyping({ name: knownAs ?? '' })}>Only on this bill</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setUnknownCode(null)}>Dismiss</button>
              </span>
            </div>
          )}
          <div className="sale-photo-row">
            {canScanWithCamera() && <button type="button" className="btn btn-primary btn-sm" onClick={() => { setLastScanned(null); setScanning(true); }}><IconScanBarcode size={16} /> Scan items</button>}
            <VoiceBillButton onHeard={heard} onProblem={(message) => showToast(message, 'error')} />
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setTyping({ name: search.trim() })}><IconPlus size={16} /> Type an item</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => photoInput.current?.click()} disabled={identifying}>
              {identifying ? 'Reading the photo…' : 'Identify from photo'}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setBrowsing(true)}><IconStore size={16} /> Browse products</button>
            <input ref={photoInput} type="file" accept="image/jpeg,image/png,image/webp" capture="environment" hidden aria-label="Item photo"
              data-testid="sale-photo" onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void identify(file); }} />
          </div>
          {search.trim() && (found.length > 0
            ? <SellableRows items={found.slice(0, 8)} inBill={inBill} onAdd={(item) => { add(item); setSearch(''); }} />
            : <p className="input-helper">Nothing matches “{search.trim()}”. Press “Type an item” to add it with a price.</p>)}
        </div>
      </div>

      <div className="sale-cart-zone">
        <div className="sale-cart-header">
          <span className="heading-4" style={{ margin: 0 }}>Current sale</span>
          <button className="btn btn-ghost btn-sm" onClick={reset} disabled={cart.length === 0}>Clear</button>
        </div>

        <div className="sale-cart-items">
          {cart.length === 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', color: 'var(--color-text-tertiary)', padding: 'var(--space-6)' }}>
              <div style={{ opacity: 0.2, marginBottom: 'var(--space-4)' }}><IconStore size={40} /></div>
              <p>Scan, say or type an item. It appears here.</p>
            </div>
          ) : (
            cart.map((line) => (
              <div key={line.variantId} className="cart-item">
                <div className="cart-item-info">
                  <div className="cart-item-name">{line.productName}</div>
                  {line.variantName && <div className="cart-item-variant">{line.variantName}</div>}
                  <div className="cart-item-price">{formatPaise(line.pricePaise)}{line.taxPercent > 0 && <> + {line.taxPercent}% GST</>}</div>
                  {limit(line) < line.quantity
                    ? <div className="cart-item-variant" role="alert" style={{ color: 'var(--color-danger)' }}>Only {limit(line)} left now. Lower the quantity.</div>
                    : !line.typed && limit(line) < 10_000 && <div className="cart-item-variant">{limit(line) - line.quantity} left after this bill</div>}
                  <button type="button" className="cart-item-remove" onClick={() => setQuantity(line.variantId, 0)} aria-label={`Remove ${line.productName}`}>Remove</button>
                </div>
                <div className="cart-item-controls">
                  <div className="cart-qty-widget">
                    <button className="cart-qty-btn" onClick={() => setQuantity(line.variantId, line.quantity - 1)} aria-label="One fewer"><IconMinus size={12} /></button>
                    <span className="cart-qty-val">{line.quantity}</span>
                    <button className="cart-qty-btn" onClick={() => setQuantity(line.variantId, line.quantity + 1)} disabled={line.quantity >= limit(line)} aria-label="One more"><IconPlus size={12} /></button>
                  </div>
                  <div className="cart-item-total">{formatPaise(line.pricePaise * line.quantity)}</div>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="sale-checkout-panel">
          <div className="cart-summary">
            <div className="cart-summary-row"><span>Subtotal</span><span>{formatPaise(subtotal)}</span></div>
            {tax > 0 && <div className="cart-summary-row"><span>GST</span><span>{formatPaise(tax)}</span></div>}
            {discountPaise > 0 && !Number.isNaN(discountPaise) && <div className="cart-summary-row" style={{ color: 'var(--color-success)' }}><span>Discount</span><span>−{formatPaise(discountPaise)}</span></div>}
            <div className="cart-total-row"><span className="cart-total-label">Total</span><span className="cart-total-val">{formatPaise(Math.max(total, 0))}</span></div>
          </div>

          <input inputMode="decimal" className="input-field" style={{ height: 40 }} placeholder="Discount ₹" value={discount} onChange={(e) => setDiscount(e.target.value)} aria-label="Discount in rupees" />
          {discountInvalid && cart.length > 0 && <span className="input-helper" style={{ color: 'var(--color-danger)' }}>The discount cannot be more than the bill.</span>}
          <button className="btn btn-primary btn-lg" onClick={() => setPaying(true)} disabled={isSubmitting || cart.length === 0 || discountInvalid} style={{ width: '100%', height: 48, marginTop: 'var(--space-2)' }}>
            Take payment · {formatPaise(Math.max(total, 0))}
          </button>
        </div>
      </div>
    </div>
  );
}
