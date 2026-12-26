import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bike, KeyRound, Loader2, Wallet } from 'lucide-react';
import { Logo } from '@/components/cpse/Logo';
import { Field as CpseField } from '@/components/cpse/Field';
import { Button } from '@/components/ui/button';
import { errorMessage } from '@/merchant/api/client';
import { useToast } from '@/merchant/hooks/useToast';
import { formatPaise } from '@/merchant/lib/money';
import {
  DOC_LABELS, VEHICLES, readRiderSession, riderApi, writeRiderSession,
  type Rider, type RiderDelivery, type RiderOffer,
} from './riderApi';

/**
 * The CPSE rider app (/rider, decision D3): a phone-first web app. Apply and
 * upload documents; once approved go online (sharing location), take offers,
 * enter the shop's pickup code and the customer's drop code, and see earnings.
 * One screen with tabs, no URL routes, so the same code runs in both apps.
 */

type Tab = 'offers' | 'active' | 'history' | 'earnings' | 'profile';
const LOCATION_EVERY_MS = 60_000;

export default function RiderApp() {
  // Decided after mounting: the server cannot see this browser's session.
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  useEffect(() => setSignedIn(Boolean(readRiderSession())), []);
  if (signedIn === null) return <div className="min-h-screen" aria-busy="true" />;
  if (!signedIn) return <Welcome onSignedIn={() => setSignedIn(true)} />;
  return <Signed onSignedOut={() => setSignedIn(false)} />;
}

// ── Signing in and applying ─────────────────────────────────────────────────

/** The same two-panel frame as the merchant and admin sign-in pages. */
function Welcome({ onSignedIn }: { onSignedIn: () => void }) {
  const [mode, setMode] = useState<'login' | 'apply'>('login');
  return (
    <div className="grid min-h-screen lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <aside className="relative hidden overflow-hidden bg-ink p-12 text-ink-foreground lg:flex lg:flex-col">
        <div className="awning absolute inset-x-0 top-0 h-3 opacity-80" aria-hidden="true" />
        <Logo tone="ink" suffix="Rider" />
        <div className="mt-auto max-w-md">
          <h1 className="font-display text-5xl font-extrabold leading-[1.02] tracking-tight">
            Deliver for <span className="text-primary">your neighbourhood.</span>
          </h1>
          <p className="mt-5 text-lg text-ink-muted">Pick up orders from local shops and drop them nearby. Get paid for every trip.</p>
          <ul className="mt-10 space-y-3 text-sm">
            {([
              [Bike, 'Take the trips you want, when you are online'],
              [KeyRound, 'Pickup and drop codes keep every handover safe'],
              [Wallet, 'See your earnings and bonuses as you go'],
            ] as const).map(([Icon, text]) => (
              <li key={text} className="flex items-center gap-3">
                <span className="grid h-9 w-9 place-items-center rounded-xl bg-sidebar-accent text-primary">
                  <Icon size={18} />
                </span>
                {text}
              </li>
            ))}
          </ul>
        </div>
      </aside>
      <main className="relative flex items-center justify-center px-5 py-24 sm:px-10 lg:py-10">
        <div className="absolute left-5 top-8 sm:left-10 sm:top-10 lg:hidden">
          <Logo suffix="Rider" />
        </div>
        <div className="w-full max-w-md">
          <h2 className="text-3xl font-extrabold">{mode === 'login' ? 'Welcome back' : 'Become a CPSE rider'}</h2>
          <p className="mt-1 text-muted-foreground">
            {mode === 'login' ? 'Sign in to see delivery offers near you.' : 'Apply in a minute. Next you upload your ID, licence and vehicle papers.'}
          </p>
          {mode === 'login' ? <SignIn onSignedIn={onSignedIn} /> : <Apply onSignedIn={onSignedIn} />}
          <div className="mt-8 space-y-2 border-t border-dashed pt-6 text-sm">
            <p>
              {mode === 'login' ? 'New here? ' : 'Already a rider? '}
              <button type="button" className="font-bold text-primary-strong underline-offset-4 hover:underline" onClick={() => setMode(mode === 'login' ? 'apply' : 'login')}>
                {mode === 'login' ? 'Become a rider' : 'Sign in'}
              </button>
            </p>
            <p className="text-muted-foreground">
              Here to shop? <a href="/v2/login" className="font-semibold text-foreground underline-offset-4 hover:underline">Customer sign in</a>
              {' · '}
              <a href="/v2/merchant/login" className="font-semibold text-foreground underline-offset-4 hover:underline">Merchant sign in</a>
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}

function Field({ id, label, children, hint }: { id: string; label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="space-y-1.5">
      <label className="block text-sm font-semibold" htmlFor={id}>{label}</label>
      {children}
      {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
    </div>
  );
}

const INPUT = 'h-12 w-full rounded-xl border border-input bg-paper px-4 text-base outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-border-strong focus:ring-2 focus:ring-ring/30';
const ALERT = 'rounded-xl border border-destructive/40 bg-destructive-soft px-4 py-3 text-sm text-destructive';

function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { session } = await riderApi.login(email.trim(), password);
      writeRiderSession(session);
      onSignedIn();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="mt-8 space-y-4" onSubmit={submit}>
      {error && <p role="alert" className={ALERT}>{error}</p>}
      <CpseField label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" required autoComplete="email" autoFocus />
      <CpseField label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Your password" required autoComplete="current-password" />
      <Button type="submit" variant="ink" size="lg" className="w-full" disabled={busy}>
        {busy ? <Loader2 className="animate-spin" /> : null}
        {busy ? 'Signing in…' : 'Sign in'}
      </Button>
    </form>
  );
}

function Apply({ onSignedIn }: { onSignedIn: () => void }) {
  const [form, setForm] = useState({ fullName: '', phone: '', email: '', password: '', vehicleType: 'scooter', vehicleNumber: '' });
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { session, emailConfirmationRequired } = await riderApi.register({
        fullName: form.fullName.trim(), phone: form.phone.trim(), email: form.email.trim(), password: form.password,
        vehicleType: form.vehicleType, ...(form.vehicleNumber.trim() ? { vehicleNumber: form.vehicleNumber.trim() } : {}),
      });
      if (session) {
        writeRiderSession(session);
        onSignedIn();
      } else if (emailConfirmationRequired) {
        setDone('Check your email to confirm your account, then sign in to upload your documents.');
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  if (done) return <p className="mt-8 rounded-xl border bg-paper px-4 py-3 text-sm" role="status">{done}</p>;
  return (
    <form className="mt-8 space-y-4" onSubmit={submit}>
      {error && <p role="alert" className={ALERT}>{error}</p>}
      <CpseField label="Full name" value={form.fullName} onChange={set('fullName')} required minLength={2} autoComplete="name" />
      <CpseField label="Mobile number" inputMode="tel" value={form.phone} onChange={set('phone')} required pattern="\+?[0-9]{10,13}" autoComplete="tel" placeholder="+91 98xxxxxxxx" />
      <Field id="a-vehicle" label="Vehicle">
        <select id="a-vehicle" className={INPUT} value={form.vehicleType} onChange={set('vehicleType')}>
          {VEHICLES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </Field>
      {form.vehicleType !== 'bicycle' && (
        <CpseField label="Vehicle number" value={form.vehicleNumber} onChange={set('vehicleNumber')} placeholder="PB10 AB 1234" maxLength={20} />
      )}
      <CpseField label="Email" type="email" value={form.email} onChange={set('email')} required autoComplete="email" placeholder="you@example.com" />
      <CpseField label="Password" type="password" hint="At least 8 characters." value={form.password} onChange={set('password')} required minLength={8} autoComplete="new-password" />
      <Button type="submit" variant="ink" size="lg" className="w-full" disabled={busy}>
        {busy ? <Loader2 className="animate-spin" /> : null}
        {busy ? 'Sending…' : 'Apply'}
      </Button>
      <p className="text-xs text-muted-foreground">CPSE checks your documents before you can take orders.</p>
    </form>
  );
}

// ── Signed in ───────────────────────────────────────────────────────────────

function Signed({ onSignedOut }: { onSignedOut: () => void }) {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: ['rider-me'], queryFn: () => riderApi.me(), retry: false });
  const [tab, setTab] = useState<Tab>('offers');

  const signOut = useCallback(async () => {
    try { await riderApi.logout(); } catch { /* the session ends here anyway */ }
    writeRiderSession(null);
    queryClient.clear();
    onSignedOut();
  }, [queryClient, onSignedOut]);

  if (me.isLoading) return <main className="rider"><p className="rider__card">Loading…</p></main>;
  if (me.error || !me.data) {
    return (
      <main className="rider">
        <div className="rider__card stack">
          <p role="alert">{errorMessage(me.error)}</p>
          <button type="button" className="btn btn-secondary" onClick={signOut}>Sign out</button>
        </div>
      </main>
    );
  }
  const rider = me.data.rider;

  return (
    <main className="rider">
      <TopBar rider={rider} onSignOut={signOut} />
      {rider.status !== 'approved' ? (
        <Onboarding rider={rider} />
      ) : (
        <>
          <nav className="rider__tabs" aria-label="Rider">
            {([['offers', 'Offers'], ['active', 'Active'], ['history', 'History'], ['earnings', 'Earnings'], ['profile', 'Profile']] as const).map(([value, label]) => (
              <button key={value} type="button" aria-current={tab === value ? 'page' : undefined} onClick={() => setTab(value)}>{label}</button>
            ))}
          </nav>
          {tab === 'offers' && <><BonusesToday /><Offers online={rider.isOnline} onAccepted={() => setTab('active')} /></>}
          {tab === 'active' && <Deliveries scope="active" />}
          {tab === 'history' && <Deliveries scope="history" />}
          {tab === 'earnings' && <Earnings />}
          {tab === 'profile' && <Profile rider={rider} />}
        </>
      )}
    </main>
  );
}

function TopBar({ rider, onSignOut }: { rider: Rider; onSignOut: () => void }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [locationNote, setLocationNote] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const send = useCallback(async (online: boolean) => {
    const position = await new Promise<GeolocationPosition | null>((resolve) => {
      if (!('geolocation' in navigator)) return resolve(null);
      navigator.geolocation.getCurrentPosition(resolve, () => resolve(null), { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 });
    });
    setLocationNote(online && !position ? 'Allow location so CPSE can send you orders near you.' : null);
    const { rider: updated } = await riderApi.availability({
      online, ...(position ? { lat: Number(position.coords.latitude.toFixed(6)), lng: Number(position.coords.longitude.toFixed(6)) } : {}),
    });
    queryClient.setQueryData(['rider-me'], { rider: updated });
  }, [queryClient]);

  // While online, keep the location fresh so offers stay nearby.
  useEffect(() => {
    if (!rider.isOnline) return undefined;
    timer.current = window.setInterval(() => { void send(true).catch(() => {}); }, LOCATION_EVERY_MS);
    return () => { if (timer.current) window.clearInterval(timer.current); };
  }, [rider.isOnline, send]);

  const toggle = useMutation({
    mutationFn: (online: boolean) => send(online),
    onError: (err) => showToast(errorMessage(err), 'error'),
  });

  return (
    <header className="rider__top">
      <div>
        <strong>{rider.fullName}</strong>
        <span className="tiny">{rider.statusLabel}</span>
      </div>
      {rider.status === 'approved' && (
        <label className={`rider__online ${rider.isOnline ? 'is-on' : ''}`}>
          <input type="checkbox" checked={rider.isOnline} disabled={toggle.isPending} onChange={(e) => toggle.mutate(e.target.checked)} />
          <span>{rider.isOnline ? 'Online' : 'Offline'}</span>
        </label>
      )}
      <button type="button" className="btn btn-ghost btn-sm" onClick={onSignOut}>Sign out</button>
      {locationNote && <p className="rider__note" role="status">{locationNote}</p>}
    </header>
  );
}

function Onboarding({ rider }: { rider: Rider }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const upload = useMutation({
    mutationFn: ({ type, file }: { type: string; file: File }) => riderApi.uploadDocument(type, file),
    onSuccess: ({ rider: updated }) => { queryClient.setQueryData(['rider-me'], { rider: updated }); showToast('Uploaded.', 'success'); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const needed = Object.keys(DOC_LABELS).filter((t) => t !== 'vehicle_rc' || rider.vehicleType !== 'bicycle');
  return (
    <section className="rider__card stack" aria-labelledby="onboarding">
      <h2 id="onboarding">{rider.status === 'applied' ? 'Your application' : rider.statusLabel}</h2>
      {rider.status === 'applied' && (
        <p>{rider.missingDocuments.length ? 'Upload these so CPSE can check them. Photos or PDFs, up to 5 MB.' : 'Thanks — CPSE is checking your documents. You can go online once approved.'}</p>
      )}
      {rider.status === 'rejected' && <p>CPSE could not approve your application{rider.statusReason ? `: ${rider.statusReason}` : '.'} You can upload better documents and ask support to look again.</p>}
      {rider.status === 'suspended' && <p>Your rider account is paused{rider.statusReason ? `: ${rider.statusReason}` : '.'} Contact CPSE support.</p>}
      {rider.status !== 'suspended' && (
        <ul className="rider__docs">
          {needed.map((type) => {
            const has = rider.documents.some((d) => d.type === type);
            return (
              <li key={type}>
                <span>{DOC_LABELS[type]}{has ? ' ✓' : ''}</span>
                <label className="btn btn-secondary btn-sm">
                  {has ? 'Replace' : 'Upload'}
                  <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" hidden aria-label={`Upload ${DOC_LABELS[type]}`}
                    onChange={(e) => { const file = e.target.files?.[0]; if (file) upload.mutate({ type, file }); e.target.value = ''; }} />
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ── Offers ──────────────────────────────────────────────────────────────────

function useNow(every = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(t);
  }, [every]);
  return now;
}

function Offers({ online, onAccepted }: { online: boolean; onAccepted: () => void }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const offers = useQuery({ queryKey: ['rider-offers'], queryFn: () => riderApi.offers(), enabled: online, refetchInterval: online ? 8_000 : false });
  const now = useNow();
  const accept = useMutation({
    mutationFn: (offer: RiderOffer) => riderApi.accept(offer.id),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['rider-deliveries'] }); showToast('Accepted. Head to the shop.', 'success'); onAccepted(); },
    onError: (err) => { showToast(errorMessage(err), 'error'); queryClient.invalidateQueries({ queryKey: ['rider-offers'] }); },
  });
  const decline = useMutation({
    mutationFn: (offer: RiderOffer) => riderApi.decline(offer.id),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['rider-offers'] }),
  });

  if (!online) return <p className="rider__card">Go online to get delivery offers near you.</p>;
  const list = (offers.data?.offers ?? []).filter((o) => new Date(o.expiresAt).getTime() > now);
  if (offers.isLoading) return <p className="rider__card">Looking for orders…</p>;
  if (list.length === 0) return <p className="rider__card">No offers right now. Stay online — new ones appear here.</p>;
  return (
    <ul className="rider__list" aria-label="Offers">
      {list.map((offer) => {
        const secondsLeft = Math.max(0, Math.round((new Date(offer.expiresAt).getTime() - now) / 1000));
        return (
          <li key={offer.id} className="rider__card stack">
            <div className="rider__spread">
              <strong className="rider__pay">{formatPaise(offer.payPaise)}{offer.bonusPaise ? <span className="rider__bonus"> + {formatPaise(offer.bonusPaise)} peak bonus</span> : null}</strong>
              <span className="tiny" aria-label="Time left">{secondsLeft}s left</span>
            </div>
            <p className="rider__line"><b>Pick up</b> {offer.pickup.name}{offer.pickup.address ? ` · ${offer.pickup.address}` : ''}</p>
            <p className="rider__line"><b>Drop</b> {offer.dropArea ?? 'Nearby'}{offer.tripKm !== null ? ` · ${offer.tripKm} km trip` : ''}</p>
            <p className="tiny">{offer.toPickupKm !== null ? `${offer.toPickupKm} km to the shop · ` : ''}about {offer.etaMinutes} min</p>
            {offer.collectCashPaise ? <p className="rider__cash">Collect cash {formatPaise(offer.collectCashPaise)}</p> : null}
            <div className="rider__actions">
              <button type="button" className="btn btn-primary" disabled={accept.isPending} onClick={() => accept.mutate(offer)}>Accept</button>
              <button type="button" className="btn btn-secondary" disabled={decline.isPending} onClick={() => decline.mutate(offer)}>Decline</button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// ── Deliveries ──────────────────────────────────────────────────────────────

function Deliveries({ scope }: { scope: 'active' | 'history' }) {
  const list = useQuery({
    queryKey: ['rider-deliveries', scope],
    queryFn: () => riderApi.deliveries(scope),
    refetchInterval: scope === 'active' ? 15_000 : false,
  });
  if (list.isLoading) return <p className="rider__card">Loading…</p>;
  if (list.error) return <p className="rider__card" role="alert">{errorMessage(list.error)}</p>;
  const rows = list.data?.data.deliveries ?? [];
  if (rows.length === 0) return <p className="rider__card">{scope === 'active' ? 'No delivery in progress. Accept an offer to start.' : 'Your finished deliveries appear here.'}</p>;
  return (
    <ul className="rider__list">
      {rows.map((d) => (scope === 'active' ? <ActiveDelivery key={d.id} delivery={d} /> : <HistoryRow key={d.id} delivery={d} />))}
    </ul>
  );
}

function Place({ title, place }: { title: string; place: RiderDelivery['drop'] }) {
  return (
    <div className="rider__place">
      <b>{title}</b>
      <span>{place.name ?? '—'}{place.address ? ` · ${place.address}` : place.area ? ` · ${place.area}` : ''}</span>
      <div className="rider__actions">
        {place.phone && <a className="btn btn-secondary btn-sm" href={`tel:${place.phone}`}>Call</a>}
        {place.mapsUrl && <a className="btn btn-secondary btn-sm" href={place.mapsUrl} target="_blank" rel="noreferrer">Directions</a>}
      </div>
    </div>
  );
}

function ActiveDelivery({ delivery }: { delivery: RiderDelivery }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [code, setCode] = useState('');
  const [giveUp, setGiveUp] = useState(false);
  const [reason, setReason] = useState('');
  const atShop = delivery.status === 'assigned';
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['rider-deliveries'] });
    queryClient.invalidateQueries({ queryKey: ['rider-earnings'] });
    queryClient.invalidateQueries({ queryKey: ["rider-statements"] });
    queryClient.invalidateQueries({ queryKey: ['rider-incentives'] });
  };
  const confirm = useMutation({
    mutationFn: () => (atShop ? riderApi.pickedUp(delivery.id, code) : riderApi.delivered(delivery.id, code)),
    onSuccess: () => { setCode(''); refresh(); showToast(atShop ? 'Picked up. Now head to the customer.' : 'Delivered. Well done!', 'success'); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const photo = useMutation({
    mutationFn: (file: File) => riderApi.proofPhoto(delivery.id, file),
    onSuccess: () => { refresh(); showToast('Photo saved.', 'success'); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  // At the door: a photo first when admins require one (migration 0058).
  const needsPhoto = !atShop && delivery.proofPhotoRequired && !delivery.proofPhoto;
  const release = useMutation({
    mutationFn: () => riderApi.cannotDeliver(delivery.id, reason.trim()),
    onSuccess: () => { refresh(); setGiveUp(false); showToast(atShop ? 'Released. It goes to another rider.' : 'Reported. The shop will decide what to do.', 'success'); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  return (
    <li className="rider__card stack">
      <div className="rider__spread">
        <strong>{delivery.orderNumber ?? 'Order'}</strong>
        <span className="badge badge-info">{delivery.statusLabel}</span>
      </div>
      <Place title="Pick up" place={delivery.pickup} />
      <Place title="Deliver to" place={delivery.drop} />
      {delivery.collectCashPaise ? <p className="rider__cash">Collect cash {formatPaise(delivery.collectCashPaise)} at the door</p> : null}
      {!atShop && (
        <div className="stack">
          <label className="input-label" htmlFor={`photo-${delivery.id}`}>
            Photo of the parcel at the door{delivery.proofPhotoRequired ? ' (required)' : ' (optional)'}
          </label>
          <input id={`photo-${delivery.id}`} className="input-field" type="file" accept="image/*" capture="environment" disabled={photo.isPending}
            onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) photo.mutate(file); }} />
          <span className="tiny" aria-live="polite">
            {photo.isPending ? 'Saving the photo…' : delivery.proofPhoto
              ? `Photo saved at ${new Date(delivery.proofPhoto.takenAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}. Take another to replace it.`
              : delivery.proofPhotoRequired ? 'Take the photo before entering the code.' : 'Helps if the customer later says it never arrived.'}
          </span>
        </div>
      )}
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (/^\d{4}$/.test(code) && !needsPhoto) confirm.mutate(); }}>
        <label className="input-label" htmlFor={`code-${delivery.id}`}>{atShop ? 'Pickup code from the shop' : 'Code from the customer'}</label>
        <input id={`code-${delivery.id}`} className="input-field rider__code" inputMode="numeric" autoComplete="one-time-code" maxLength={4}
          value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 4))} placeholder="0000" />
        <button type="submit" className="btn btn-primary rider__wide" disabled={confirm.isPending || code.length !== 4 || needsPhoto}>
          {atShop ? 'Picked up' : 'Delivered'}
        </button>
      </form>
      {!giveUp ? (
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setGiveUp(true)}>{atShop ? "I can't do this one" : "Can't deliver"}</button>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); if (reason.trim().length >= 3) release.mutate(); }}>
          <label className="input-label" htmlFor={`why-${delivery.id}`}>What happened?</label>
          <input id={`why-${delivery.id}`} className="input-field" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)}
            placeholder={atShop ? 'e.g. Vehicle broke down' : 'e.g. Customer not answering'} />
          <div className="rider__actions">
            <button type="submit" className="btn btn-danger" disabled={release.isPending || reason.trim().length < 3}>Send</button>
            <button type="button" className="btn btn-secondary" onClick={() => setGiveUp(false)}>Back</button>
          </div>
        </form>
      )}
    </li>
  );
}

function HistoryRow({ delivery }: { delivery: RiderDelivery }) {
  return (
    <li className="rider__card rider__spread">
      <span>
        <strong>{delivery.orderNumber ?? 'Order'}</strong>
        <span className="tiny"> · {new Date(delivery.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span>
        <br />
        <span className="tiny">{delivery.pickup.name}{delivery.distanceKm !== null ? ` · ${delivery.distanceKm} km` : ''}</span>
      </span>
      <span className="badge">{delivery.statusLabel}</span>
    </li>
  );
}

// ── Earnings and profile ────────────────────────────────────────────────────

const EARNING_LABELS: Record<string, string> = {
  delivery: 'Delivery', cancellation: 'Cancelled trip', peak_bonus: 'Peak bonus', target_bonus: 'Daily target bonus', adjustment: 'Correction',
};

const weekDay = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });

/** Pay week by week, Monday to Sunday (migration 0068); nothing before the first week with pay. */
export function WeeklyPay() {
  const query = useQuery({ queryKey: ["rider-statements"], queryFn: () => riderApi.statements() });
  const weeks = query.data?.weeks ?? [];
  if (weeks.length === 0) return null;
  return (
    <section className="rider__card stack" aria-labelledby="weekly-pay">
      <h2 id="weekly-pay">Week by week</h2>
      <ul className="rider__lines">
        {weeks.map((w) => (
          <li key={w.start}>
            <span>
              {weekDay(w.start)} to {weekDay(w.endsOn)}
              <br />
              <span className="tiny">
                {w.trips} {w.trips === 1 ? "trip" : "trips"} ·{" "}
                {!w.isOver
                  ? "this week, still running"
                  : w.unpaidPaise === 0
                    ? "paid"
                    : w.unpaidPaise < 0
                      ? `${formatPaise(-w.unpaidPaise)} to be taken off your next payout`
                      : `${formatPaise(w.unpaidPaise)} to be paid`}
              </span>
            </span>
            <span>{formatPaise(w.totalPaise)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Today's bonuses and progress (migration 0059); nothing when there are none. */
function BonusesToday() {
  const query = useQuery({ queryKey: ['rider-incentives'], queryFn: () => riderApi.incentives(), refetchInterval: 60_000 });
  const bonuses = (query.data?.bonuses ?? []).filter((b) => b.state !== 'over' || b.earnedPaise > 0);
  if (bonuses.length === 0) return null;
  return (
    <section className="rider__card stack" aria-labelledby="bonuses-today">
      <h2 id="bonuses-today">Bonuses today</h2>
      <ul className="rider__lines">
        {bonuses.map((b) => (
          <li key={b.id}>
            <span>
              {b.name}{b.zone?.name ? ` · ${b.zone.name}` : ''}
              <br />
              <span className="tiny">
                {b.kind === 'peak'
                  ? `+${formatPaise(b.amountPaise)} per delivery, ${b.startTime}–${b.endTime}${b.state === 'now' ? ' · on now' : b.state === 'later' ? ' · later today' : ' · over'}`
                  : b.state === 'earned'
                    ? `Earned: ${b.targetDeliveries} deliveries done`
                    : `${b.progress ?? 0} of ${b.targetDeliveries} deliveries`}
              </span>
              {b.kind === 'daily_target' && b.state !== 'earned' && (
                <progress className="rider__progress" max={b.targetDeliveries ?? 1} value={b.progress ?? 0} aria-label={`${b.name} progress`} />
              )}
            </span>
            <span>{b.earnedPaise > 0 ? `${formatPaise(b.earnedPaise)} earned` : b.kind === 'daily_target' ? formatPaise(b.amountPaise) : ''}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Earnings() {
  const query = useQuery({ queryKey: ['rider-earnings'], queryFn: () => riderApi.earnings() });
  if (query.isLoading) return <p className="rider__card">Loading…</p>;
  if (query.error || !query.data) return <p className="rider__card" role="alert">{errorMessage(query.error)}</p>;
  const { summary, earnings, payouts } = query.data.data;
  return (
    <div className="stack">
      <BonusesToday />
      <section className="rider__card rider__tiles" aria-label="Earnings summary">
        <div><span className="tiny">Today</span><strong>{formatPaise(summary.todayPaise)}</strong></div>
        <div><span className="tiny">To be paid</span><strong>{formatPaise(summary.unpaidPaise)}</strong></div>
        <div><span className="tiny">Paid so far</span><strong>{formatPaise(summary.paidPaise)}</strong></div>
      </section>
      <WeeklyPay />
      <section className="rider__card stack" aria-labelledby="earning-lines">
        <h2 id="earning-lines">Trips</h2>
        {earnings.length === 0 ? <p className="tiny">Nothing yet.</p> : (
          <ul className="rider__lines">
            {earnings.map((e) => (
              <li key={e.id}>
                <span>{EARNING_LABELS[e.kind] ?? 'Earning'}{e.note ? `: ${e.note}` : ''}{e.distanceKm !== null ? ` · ${e.distanceKm} km` : ''}<br /><span className="tiny">{new Date(e.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span></span>
                <span>{formatPaise(e.amountPaise)}{e.paid ? <span className="tiny"> · paid</span> : null}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {payouts.length > 0 && (
        <section className="rider__card stack" aria-labelledby="payouts">
          <h2 id="payouts">Payouts</h2>
          <ul className="rider__lines">
            {payouts.map((p) => <li key={p.id}><span>{new Date(p.at).toLocaleDateString('en-IN')}<br /><span className="tiny">Ref {p.reference}</span></span><span>{formatPaise(p.amountPaise)}</span></li>)}
          </ul>
        </section>
      )}
    </div>
  );
}

function Profile({ rider }: { rider: Rider }) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const [form, setForm] = useState({
    phone: rider.phone, vehicleNumber: rider.vehicleNumber ?? '', emergencyContactName: rider.emergencyContactName ?? '', emergencyContactPhone: rider.emergencyContactPhone ?? '',
  });
  const save = useMutation({
    mutationFn: () => riderApi.updateMe({
      phone: form.phone.trim(), vehicleNumber: form.vehicleNumber.trim() || null,
      emergencyContactName: form.emergencyContactName.trim() || null, emergencyContactPhone: form.emergencyContactPhone.trim() || null,
    }),
    onSuccess: ({ rider: updated }) => { queryClient.setQueryData(['rider-me'], { rider: updated }); showToast('Saved.', 'success'); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  return (
    <form className="rider__card stack" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <Field id="p-phone" label="Mobile number"><input id="p-phone" className="input-field" inputMode="tel" value={form.phone} onChange={set('phone')} /></Field>
      <Field id="p-vehicle" label="Vehicle number"><input id="p-vehicle" className="input-field" value={form.vehicleNumber} onChange={set('vehicleNumber')} maxLength={20} /></Field>
      <Field id="p-ec-name" label="Emergency contact name"><input id="p-ec-name" className="input-field" value={form.emergencyContactName} onChange={set('emergencyContactName')} /></Field>
      <Field id="p-ec-phone" label="Emergency contact number"><input id="p-ec-phone" className="input-field" inputMode="tel" value={form.emergencyContactPhone} onChange={set('emergencyContactPhone')} /></Field>
      <button type="submit" className="btn btn-primary rider__wide" disabled={save.isPending}>Save</button>
      <p className="tiny">Bank details are not kept in the app. CPSE pays you and records the payout here.</p>
    </form>
  );
}
