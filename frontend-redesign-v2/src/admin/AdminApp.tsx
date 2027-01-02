import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { CoinCampaigns } from '@/merchant/components/rewards/CoinCampaigns';
import { NavLink, Navigate, Route, Routes, useNavigate } from './router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Coins, IndianRupee, LayoutGrid, MapPin, MessageSquareWarning, ShieldCheck, Store, TriangleAlert, UserRound, History, Loader2 } from 'lucide-react';
import { useRouterState } from '@tanstack/react-router';
import {
  adminApi, readAdminSession, writeAdminSession,
  type AdminAccount, type AdminAction, type AdminMe, type AdminStoreRow, type ReviewRow,
  type RewardEntry, type RewardSettings, type VoucherBrand,
} from './adminApi';
import { DeliveryPage, RidersPage } from './AdminDelivery';
import { CityRules } from './AdminCityRules';
import { PlatformCoupons, Referrals } from './AdminPromotions';
import { GooglePage } from './AdminGoogle';
import { PayoutsAdminPage } from './AdminPayouts';
import { AlertBanner, AlertsPage } from './AdminAlerts';
import { useAlertSummary } from './useAlertSummary';
import { FinancePage } from './AdminFinance';
import { ApiError, errorMessage } from '@/merchant/api/client';
import { useToast } from '@/merchant/hooks/useToast';
import { Logo } from '@/components/cpse/Logo';
import { Field } from '@/components/cpse/Field';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, Modal, PageHeader, Pagination, Spinner, SubTabs, formatDateTime } from '@/merchant/components/common/ui';
import { IconCheck, IconClipboard, IconDashboard, IconHistory, IconLogOut, IconSearch, IconStore, IconTag, IconUser } from '@/merchant/components/icons/Icons';
import { formatPaise } from '@/merchant/lib/money';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { RewardAnalyticsView } from './AdminRewardAnalytics';

/**
 * The CPSE admin portal in the V2 design, at /v2/admin — the same screens
 * as the original console (frontend/merchant/src/admin), restyled. Its own app at /admin (migrations 0039, 0045): an
 * overview, store verification, every store and account, escalated support,
 * the admins themselves and the log of what they did. Every call goes to
 * /admin, which checks the admin's role on each request; the console only
 * shows what that role allows, so nothing here is the real gate.
 */

const AdminContext = createContext<AdminMe | null>(null);
const useAdmin = () => useContext(AdminContext)!;
/** What this admin's role allows (migration 0051). The server checks again; this only hides what would be refused. */
const useCan = () => {
  const admin = useAdmin();
  return (permission: string) => !admin.permissions || admin.permissions.includes(permission);
};
const PAGE_PERMISSION: Record<string, string> = {
  '/admin/overview': 'overview.view', '/admin/verifications': 'stores.review', '/admin/stores': 'stores.view', '/admin/accounts': 'accounts.view',
  '/admin/support': 'support.handle', '/admin/rewards': 'rewards.view', '/admin/finance': 'reconciliation.view', '/admin/delivery': 'delivery.view', '/admin/riders': 'delivery.view', '/admin/payouts': 'payouts.manage', '/admin/google': 'google.view', '/admin/alerts': 'alerts.view', '/admin/admins': 'admins.manage', '/admin/log': 'log.view',
};
const allowed = (admin: AdminMe) => (item: { to: string }) => !admin.permissions || admin.permissions.includes(PAGE_PERMISSION[item.to] ?? '');

/** A page this role may not open: say so, instead of a page of refused requests. */
function Gate({ permission, children }: { permission: string; children: ReactNode }) {
  const admin = useAdmin();
  if (admin.permissions && !admin.permissions.includes(permission)) {
    return <EmptyState icon={<IconUser size={32} />} title="Not part of your role" description={`Your role (${admin.roleLabel ?? admin.role}) cannot open this page. Ask a super admin if you need it.`} />;
  }
  return <>{children}</>;
}

const NAV: { to: string; label: string; icon: ReactNode }[] = [
  { to: '/admin/overview', label: 'Overview', icon: <IconDashboard size={18} /> },
  { to: '/admin/verifications', label: 'Store verification', icon: <IconCheck size={18} /> },
  { to: '/admin/stores', label: 'Stores', icon: <IconStore size={18} /> },
  { to: '/admin/accounts', label: 'Accounts', icon: <IconUser size={18} /> },
  { to: '/admin/support', label: 'Escalated support', icon: <IconClipboard size={18} /> },
  { to: '/admin/rewards', label: 'Rewards', icon: <IconTag size={18} /> },
  { to: '/admin/finance', label: 'Finance', icon: <IndianRupee size={18} /> },
  { to: '/admin/delivery', label: 'Delivery', icon: <IconStore size={18} /> },
  { to: '/admin/riders', label: 'Riders', icon: <IconUser size={18} /> },
  { to: '/admin/payouts', label: 'Payouts', icon: <Coins size={18} /> },
  { to: '/admin/google', label: 'Google Maps', icon: <MapPin size={18} /> },
  { to: '/admin/alerts', label: 'Alerts', icon: <TriangleAlert size={18} /> },
  { to: '/admin/admins', label: 'Admins', icon: <IconUser size={18} /> },
  { to: '/admin/log', label: 'Activity log', icon: <IconHistory size={18} /> },
];

const MOBILE_NAV = [
  { to: '/admin/overview', label: 'Overview', icon: <IconDashboard size={20} /> },
  { to: '/admin/verifications', label: 'Review', icon: <ShieldCheck size={20} /> },
  { to: '/admin/stores', label: 'Stores', icon: <Store size={20} /> },
];

const MORE_NAV = [
  { to: '/admin/accounts', label: 'Accounts', icon: <UserRound size={18} /> },
  { to: '/admin/support', label: 'Escalated support', icon: <MessageSquareWarning size={18} /> },
  { to: '/admin/rewards', label: 'Rewards', icon: <Coins size={18} /> },
  { to: '/admin/finance', label: 'Finance', icon: <IndianRupee size={18} /> },
  { to: '/admin/delivery', label: 'Delivery', icon: <Store size={18} /> },
  { to: '/admin/riders', label: 'Riders', icon: <UserRound size={18} /> },
  { to: '/admin/payouts', label: 'Payouts', icon: <Coins size={18} /> },
  { to: '/admin/google', label: 'Google Maps', icon: <MapPin size={18} /> },
  { to: '/admin/alerts', label: 'Alerts', icon: <TriangleAlert size={18} /> },
  { to: '/admin/admins', label: 'Admins', icon: <UserRound size={18} /> },
  { to: '/admin/log', label: 'Activity log', icon: <History size={18} /> },
];

function AdminLoadingSkeleton({ fullPage = false }: { fullPage?: boolean }) {
  const block = 'admin-skeleton__block animate-pulse motion-reduce:animate-none';
  const content = (
    <div className="admin-skeleton__content" aria-hidden="true">
      <div className="admin-skeleton__heading">
        <div className={`${block} h-8 w-44`} />
        <div className={`${block} h-4 w-64 max-w-[65vw]`} />
      </div>
      <div className="admin-skeleton__metrics">
        {[0, 1, 2, 3].map((item) => <div key={item} className={`${block} h-24 rounded-2xl`} />)}
      </div>
      <div className="admin-skeleton__panel">
        <div className={`${block} h-5 w-40`} />
        {[0, 1, 2, 3].map((item) => <div key={item} className={`${block} h-10 w-full rounded-lg`} />)}
      </div>
    </div>
  );

  if (!fullPage) {
    return <div className="admin-skeleton" role="status" aria-busy="true" aria-label="Loading admin page"><span className="sr-only">Loading admin page…</span>{content}</div>;
  }

  return (
    <div className="admin-skeleton admin-skeleton--workspace" role="status" aria-busy="true" aria-label="Loading admin workspace">
      <span className="sr-only">Loading admin workspace…</span>
      <aside className="admin-skeleton__side" aria-hidden="true">
        <div className={`${block} h-10 w-36 rounded-lg`} />
        <div className="admin-skeleton__nav">
          {[0, 1, 2, 3, 4, 5].map((item) => <div key={item} className={`${block} h-10 w-full rounded-xl`} />)}
        </div>
        <div className={`${block} h-8 w-28 rounded-lg`} />
      </aside>
      <div className="admin-skeleton__mobile-bar" aria-hidden="true"><div className={`${block} h-9 w-9 rounded-xl`} /><div className={`${block} h-4 w-20`} /><div className={`${block} ml-auto h-9 w-9 rounded-full`} /></div>
      <main className="admin-skeleton__main">{content}</main>
      <div className="admin-skeleton__mobile-nav" aria-hidden="true">{[0, 1, 2, 3].map((item) => <div key={item}><div className={`${block} mx-auto h-6 w-6 rounded-lg`} /><div className={`${block} mx-auto mt-1 h-2 w-12`} /></div>)}</div>
    </div>
  );
}

export default function AdminApp() {
  // The session lives in this browser only, so the server cannot know it: both
  // render "unknown" first and the browser decides after mounting (no mismatch).
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  useEffect(() => setSignedIn(readAdminSession() !== null), []);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [moreOpen, setMoreOpen] = useState(false);
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const me = useQuery({ queryKey: ['admin-me'], queryFn: () => adminApi.me(), enabled: signedIn === true, retry: false });

  const seesAlerts = signedIn === true && Boolean(me.data?.admin.permissions?.includes('alerts.view'));
  const alertCount = useAlertSummary(seesAlerts).data?.open ?? 0;

  useEffect(() => {
    // A token that is no longer an admin's (or expired past refresh) signs out here only.
    if (me.error instanceof ApiError && (me.error.status === 401 || me.error.status === 403)) {
      writeAdminSession(null);
      setSignedIn(false);
    }
  }, [me.error]);

  const signOut = async () => {
    try { await adminApi.logout(); } catch { /* local sign-out is what matters */ }
    writeAdminSession(null);
    queryClient.removeQueries({ queryKey: ['admin-me'] });
    setSignedIn(false);
  };

  if (signedIn === null) return <AdminLoadingSkeleton fullPage />;
  if (!signedIn) return <AdminLogin onSignedIn={() => setSignedIn(true)} />;
  if (me.isLoading) return <AdminLoadingSkeleton fullPage />;
  if (me.error || !me.data) return <div className="admin-loading"><ErrorState error={me.error} onRetry={() => me.refetch()} /></div>;
  const admin = me.data.admin;
  const nav = NAV.filter(allowed(admin));
  const mobileNav = MOBILE_NAV.filter(allowed(admin));
  const moreNav = MORE_NAV.filter(allowed(admin));

  return (
    <AdminContext.Provider value={admin}>
      <div className="min-h-screen bg-background lg:grid lg:grid-cols-[16rem_minmax(0,1fr)]">
        {/* Desktop keeps the full navigation; mobile uses a compact header and bottom tabs. */}
        <aside className="admin-v2__side bg-sidebar text-sidebar-foreground">
          <div className="admin-v2__brand">
            <Logo tone="ink" suffix="Admin" />
          </div>
          <nav className="admin-v2__nav" aria-label="Admin">
            {nav.map((item) => (
              <NavLink key={item.to} to={item.to} className={({ isActive }) => `admin-v2__link${isActive ? ' is-active' : ''}`}>
                {item.icon}<span>{item.label}</span>
                {item.to === '/admin/alerts' && <AlertCount count={alertCount} />}
              </NavLink>
            ))}
          </nav>
          <div className="admin-v2__me">
            <span className="admin-v2__email" title={admin.email}>{admin.email}{admin.roleLabel ? ` · ${admin.roleLabel}` : ''}</span>
            <button type="button" className="admin-v2__signout" onClick={signOut}><IconLogOut size={16} /> Sign out</button>
          </div>
        </aside>
        <header className="admin-v2__mobile-header">
          <div className="admin-v2__mobile-brand" aria-label="CPSE Admin"><Logo size="sm" markOnly /><span>Admin</span></div>
          <span className="admin-v2__mobile-admin">Platform administration</span>
          <button type="button" className="admin-v2__mobile-signout" onClick={signOut} aria-label="Sign out" title="Sign out"><IconLogOut size={18} /></button>
        </header>
        <main className="admin__main" id="main">
          <div className="admin__content">
            <AlertBanner enabled={seesAlerts} />
            <Routes>
              <Route path="overview" element={<Gate permission="overview.view"><OverviewPage /></Gate>} />
              <Route path="verifications" element={<Gate permission="stores.review"><VerificationQueue /></Gate>} />
              <Route path="stores" element={<Gate permission="stores.view"><StoresPage /></Gate>} />
              <Route path="accounts" element={<Gate permission="accounts.view"><AccountsPage /></Gate>} />
              <Route path="support" element={<Gate permission="support.handle"><SupportQueue /></Gate>} />
              <Route path="rewards" element={<Gate permission="rewards.view"><RewardsPage /></Gate>} />
              <Route path="finance" element={<Gate permission="reconciliation.view"><FinanceRoute /></Gate>} />
              <Route path="delivery" element={<Gate permission="delivery.view"><DeliveryRoute /></Gate>} />
              <Route path="riders" element={<Gate permission="delivery.view"><RidersRoute /></Gate>} />
              <Route path="payouts" element={<Gate permission="payouts.manage"><PayoutsAdminPage /></Gate>} />
              <Route path="google" element={<Gate permission="google.view"><GoogleRoute /></Gate>} />
              <Route path="alerts" element={<Gate permission="alerts.view"><AlertsRoute /></Gate>} />
              <Route path="admins" element={<Gate permission="admins.manage"><AdminsPage /></Gate>} />
              <Route path="log" element={<Gate permission="log.view"><LogPage /></Gate>} />
              <Route path="*" element={<Navigate to={nav[0]?.to ?? '/admin/overview'} replace />} />
            </Routes>
          </div>
        </main>
        <nav className="admin-v2__mobile-nav" aria-label="Admin navigation">
          {mobileNav.map((item) => (
            <NavLink key={item.to} to={item.to} className={({ isActive }) => `admin-v2__mobile-tab${isActive ? ' is-active' : ''}`}>
              <span className="admin-v2__mobile-tab-icon">{item.icon}</span><span>{item.label}</span>
            </NavLink>
          ))}
          <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
            <DropdownMenuTrigger className={`admin-v2__mobile-tab${moreNav.some((item) => pathname === `/v2${item.to}` || pathname.startsWith(`/v2${item.to}/`)) ? ' is-active' : ''}`} aria-label="More admin pages" aria-haspopup="menu">
              <span className="admin-v2__mobile-tab-icon"><LayoutGrid size={20} /></span><span>More</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top" sideOffset={10} className="admin-v2__more-menu">
              <DropdownMenuLabel>More admin pages</DropdownMenuLabel>
              {moreNav.map((item) => (
                <DropdownMenuItem key={item.to} onSelect={() => { setMoreOpen(false); navigate(item.to); }}>
                  {item.icon}<span>{item.label}</span>
                  {item.to === '/admin/alerts' && <AlertCount count={alertCount} />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </nav>
      </div>
    </AdminContext.Provider>
  );
}

/** Open alerts, next to the menu item. */
function AlertCount({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span className="ml-auto rounded-full bg-destructive px-2 text-xs font-bold leading-5 text-destructive-foreground">
      {count}
      <span className="sr-only"> open</span>
    </span>
  );
}

function AdminLogin({ onSignedIn }: { onSignedIn: () => void }) {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { session } = await adminApi.login(email.trim(), password);
      writeAdminSession(session);
      onSignedIn();
      navigate('/admin/overview', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid min-h-screen lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <aside className="relative hidden overflow-hidden bg-ink p-12 text-ink-foreground lg:flex lg:flex-col">
        <div className="awning absolute inset-x-0 top-0 h-3 opacity-80" aria-hidden="true" />
        <Logo tone="ink" suffix="Admin" />
        <div className="mt-auto max-w-md">
          <h1 className="font-display text-5xl font-extrabold leading-[1.02] tracking-tight">
            Looking after <span className="text-primary">every CPSE shop.</span>
          </h1>
          <p className="mt-5 text-lg text-ink-muted">Review stores, support customers and keep neighbourhood commerce running smoothly.</p>
          <ul className="mt-10 space-y-3 text-sm">
            {[
              [IconCheck, 'Review shop applications'],
              [IconClipboard, 'Help customers and shop owners'],
              [IconHistory, 'Keep platform actions accountable'],
            ].map(([Icon, text]: any) => (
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
      <main className="relative flex min-h-screen items-center justify-center px-5 py-10 sm:px-10">
        <div className="absolute left-5 top-8 sm:left-10 sm:top-10 lg:hidden">
          <Logo suffix="Admin" />
        </div>
        <div className="w-full max-w-md">
          <h2 className="text-3xl font-extrabold">Welcome back</h2>
          <p className="mt-1 text-muted-foreground">Sign in to manage CPSE shops and platform support.</p>
          <form className="mt-8 space-y-4" onSubmit={submit}>
            {error ? <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive-soft px-4 py-3 text-sm text-destructive">{error}</p> : null}
            <Field label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" required autoComplete="username" autoFocus />
            <Field label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Your password" required autoComplete="current-password" />
            <Button type="submit" variant="ink" size="lg" className="w-full" disabled={busy}>
              {busy ? <Loader2 className="animate-spin" /> : null}
              {busy ? 'Signing in…' : 'Sign in'}
            </Button>
          </form>
          <div className="mt-8 space-y-2 border-t border-dashed pt-6 text-sm">
            <p className="text-muted-foreground">
              Here to shop? <a href="/v2/" className="font-bold text-foreground underline-offset-4 hover:underline">Customer home</a>
            </p>
            <p className="text-muted-foreground">
              Run a shop? <a href="/v2/merchant/login" className="font-bold text-foreground underline-offset-4 hover:underline">Merchant sign in</a>
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}

// ── Shared ──────────────────────────────────────────────────────────────────

const STATUS_BADGE: Record<string, string> = { pending: 'badge-warning', verified: 'badge-success', rejected: 'badge-danger', not_submitted: 'badge-neutral' };
const ACCOUNT_TYPE: Record<AdminAccount['type'], string> = { customer: 'Customer', merchant: 'Shop owner', admin: 'Admin' };
const ACTION_LABELS: Record<string, string> = {
  store_approved: 'Approved store', store_rejected: 'Sent store back', store_verification_revoked: 'Revoked verification',
  store_unpublished: 'Took store off CPSE', account_suspended: 'Suspended account', account_reinstated: 'Reinstated account',
  system_alert_acknowledged: 'Is looking at an alert', system_alert_closed: 'Closed an alert',
  payout_settings_changed: 'Changed payout rules', payout_terms_changed: 'Changed payout terms', payout_account_approved: 'Approved payout account',
  payout_account_rejected: 'Refused payout account', merchant_payout_started: 'Paid a shop', merchant_payable_adjusted: 'Corrected a shop balance', merchant_payout_reviewed: 'Checked a payout', payable_hold_settled: 'Settled a held order',
  admin_added: 'Made admin', admin_removed: 'Removed admin',
};

function actionDetail(a: AdminAction) {
  if (a.action === 'store_approved' && a.details.published) return 'and published it';
  return '';
}

function ActionList({ actions, empty = 'Nothing yet.' }: { actions: AdminAction[]; empty?: string }) {
  if (actions.length === 0) return <p className="muted">{empty}</p>;
  return (
    <ul className="admin-log">
      {actions.map((a) => (
        <li key={a.id}>
          <div><strong>{ACTION_LABELS[a.action] ?? a.action}</strong>{a.target.label ? ` · ${a.target.label}` : ''} {actionDetail(a) && <span className="muted">{actionDetail(a)}</span>}</div>
          {a.reason && <div className="admin-log__reason">“{a.reason}”</div>}
          <div className="tiny">{a.admin.email} · {formatDateTime(a.at)}</div>
        </li>
      ))}
    </ul>
  );
}

/** A reason box and a confirm button, inside the dialog — no browser prompts. */
function ReasonForm({ id, label, placeholder, submitLabel, danger = true, busy, onSubmit }: {
  id: string; label: string; placeholder?: string; submitLabel: string; danger?: boolean; busy: boolean; onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  return (
    <form className="admin-reason" onSubmit={(e) => { e.preventDefault(); if (reason.trim().length >= 3) onSubmit(reason.trim()); }}>
      <label className="input-label" htmlFor={id}>{label}</label>
      <textarea id={id} className="input-field" rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={placeholder} />
      <div><button type="submit" className={`btn ${danger ? 'btn-danger' : 'btn-primary'} btn-sm`} disabled={busy || reason.trim().length < 3}>{busy ? 'Working…' : submitLabel}</button></div>
    </form>
  );
}

// ── Overview ────────────────────────────────────────────────────────────────

function OverviewPage() {
  const query = useQuery({ queryKey: ['admin-overview'], queryFn: () => adminApi.overview(), refetchInterval: 60_000 });
  const o = query.data?.overview;
  const Tile = ({ label, value, to, tone }: { label: string; value: number; to?: string; tone?: 'warn' }) => {
    const inner = <><div className="metric__label">{label}</div><div className={`metric__value${tone && value > 0 ? ' admin-warn' : ''}`}>{value}</div></>;
    return to ? <NavLink to={to} className="metric-tile admin-tile-link">{inner}</NavLink> : <div className="metric-tile">{inner}</div>;
  };
  return (
    <div>
      <PageHeader title="Overview" subtitle="What needs your attention, and the platform at a glance." />
      {query.isLoading ? <AdminLoadingSkeleton /> : query.error || !o ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : (
        <div className="stack">
          <section>
            <h2 className="admin-section-title">Needs attention</h2>
            <div className="metric-grid">
              <Tile label="Stores waiting for review" value={o.stores.waitingForReview} to="/admin/verifications" tone="warn" />
              <Tile label="Owners who pressed Publish" value={o.stores.waitingToPublish} to="/admin/verifications" />
              <Tile label="Escalated conversations" value={o.support.escalated} to="/admin/support" tone="warn" />
            </div>
          </section>
          <section>
            <h2 className="admin-section-title">Platform</h2>
            <div className="metric-grid">
              <Tile label="Stores" value={o.stores.total} to="/admin/stores" />
              <Tile label="Live stores" value={o.stores.published} to="/admin/stores" />
              <Tile label="Shop owners" value={o.accounts.merchants} to="/admin/accounts" />
              <Tile label="Customers" value={o.accounts.customers} to="/admin/accounts" />
              <Tile label="Suspended accounts" value={o.accounts.suspended} to="/admin/accounts" />
            </div>
          </section>
          <section>
            <h2 className="admin-section-title">Recent admin actions</h2>
            <ActionList actions={o.recentActions} empty="No admin actions yet." />
          </section>
        </div>
      )}
    </div>
  );
}

// ── Verification ────────────────────────────────────────────────────────────

function VerificationQueue() {
  const [status, setStatus] = useState('pending');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<{ storeId: string; name: string } | null>(null);
  const query = useQuery({ queryKey: ['admin-queue', status, page], queryFn: () => adminApi.queue({ status, page }) });
  const rows = query.data?.data.stores ?? [];
  return (
    <div>
      <PageHeader title="Store verification" subtitle="Check each shop's details and documents. A shop goes live only once verified — and goes live at once on approval if its owner already pressed Publish." />
      <SubTabs value={status} onChange={(v) => { setStatus(v); setPage(1); }} options={[
        { value: 'pending', label: 'Waiting for review' }, { value: 'rejected', label: 'Sent back' }, { value: 'verified', label: 'Verified' }, { value: 'not_submitted', label: 'Not submitted' },
      ]} />
      {query.isLoading ? <AdminLoadingSkeleton /> : query.error ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : rows.length === 0 ? (
        <EmptyState icon={<IconCheck size={32} />} title="Nothing here" description={status === 'pending' ? 'Shops appear here when their owner sends them for verification.' : 'No shops in this state.'} />
      ) : (
        <div className="table-container">
          <table className="table">
            <thead><tr><th>Shop</th><th>Legal name</th><th>City</th><th>Submitted</th><th>Status</th><th /></tr></thead>
            <tbody>{rows.map((r: ReviewRow) => (
              <tr key={r.storeId}>
                <td>{r.name}<div className="tiny mono">{r.slug}</div></td>
                <td>{r.legalName ?? '—'}</td>
                <td>{r.city ?? '—'}</td>
                <td className="tiny">{r.submittedAt ? formatDateTime(r.submittedAt) : '—'}</td>
                <td><span className={`badge ${STATUS_BADGE[r.status]}`}>{r.statusLabel}</span></td>
                <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen({ storeId: r.storeId, name: r.name })}>Review</button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <Pagination meta={query.data?.meta} onPage={setPage} />
      {open && <ReviewModal storeId={open.storeId} name={open.name} onClose={() => setOpen(null)} />}
    </div>
  );
}

function ReviewModal({ storeId, name, onClose }: { storeId: string; name: string; onClose: () => void }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['admin-review', storeId], queryFn: () => adminApi.review(storeId) });
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const refresh = () => {
    for (const key of ['admin-queue', 'admin-stores', 'admin-store', 'admin-overview']) queryClient.invalidateQueries({ queryKey: [key] });
  };
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') => (decision === 'approve' ? adminApi.approve(storeId, note.trim() || undefined) : adminApi.reject(storeId, reason.trim(), note.trim() || undefined)),
    onSuccess: (data) => {
      queryClient.setQueryData(['admin-review', storeId], data);
      refresh();
      showToast(
        data.verification.status === 'verified'
          ? data.published ? `${name} is verified and now live. The owner has been told.` : `${name} is verified. The owner has been told.`
          : `${name} was sent back with your reason.`,
        'success',
      );
      onClose();
    },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const revoke = useMutation({
    mutationFn: (why: string) => adminApi.reject(storeId, why),
    onSuccess: (data) => { queryClient.setQueryData(['admin-review', storeId], data); refresh(); showToast(`${name} is no longer verified and was taken off CPSE.`, 'success'); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const openDocument = async (documentId: string) => {
    try {
      const { url } = await adminApi.documentUrl(storeId, documentId);
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      showToast(errorMessage(err), 'error');
    }
  };
  const v = query.data?.verification;
  const canDecide = v?.status === 'pending';
  return (
    <Modal title={`Review ${name}`} size="lg" onClose={onClose} busy={decide.isPending || revoke.isPending}
      footer={canDecide ? (
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
          <button type="button" className="btn btn-danger" disabled={decide.isPending || reason.trim().length < 3} onClick={() => decide.mutate('reject')}>Send back</button>
          <button type="button" className="btn btn-primary" disabled={decide.isPending || (v?.missing.length ?? 0) > 0} onClick={() => decide.mutate('approve')}>
            {query.data?.store.publishRequestedAt ? 'Approve and publish' : 'Approve'}
          </button>
        </>
      ) : undefined}>
      {query.isLoading ? <Spinner /> : query.error ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : v && query.data && (
        <div className="stack">
          {canDecide && query.data.store.publishRequestedAt && (
            <div className="alert-strip alert-strip-info">The owner already pressed Publish ({formatDateTime(query.data.store.publishRequestedAt)}). Approving puts the store live straight away.</div>
          )}
          <dl className="kv">
            <dt>Status</dt><dd><span className={`badge ${STATUS_BADGE[v.status]}`}>{v.statusLabel}</span></dd>
            <dt>Shop</dt><dd>{query.data.store.name} · {query.data.store.address || 'no address'}</dd>
            <dt>Contact</dt><dd>{[query.data.store.phone, query.data.store.email].filter(Boolean).join(' · ') || '—'}</dd>
            <dt>Legal name</dt><dd>{v.details.legalName ?? '—'}</dd>
            <dt>Business type</dt><dd>{v.details.businessType ?? '—'}</dd>
            <dt>Owner</dt><dd>{[v.details.ownerName, v.details.ownerPhone, v.details.ownerEmail].filter(Boolean).join(' · ') || '—'}</dd>
            <dt>GST</dt><dd>{v.details.gstApplicable ? v.details.gstin ?? 'GSTIN missing' : 'Not registered'}</dd>
          </dl>
          {v.missing.length > 0 && <div className="alert-strip alert-strip-warning">Incomplete: {v.missing.join(', ')}. It cannot be approved yet.</div>}
          <section>
            <h3 className="admin-section-title">Documents</h3>
            {v.documents.length === 0 ? <p className="muted">None uploaded.</p> : (
              <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
                {v.documents.map((d) => (
                  <li key={d.id} className="row-between">
                    <span>{d.label} <span className="tiny">({d.mimeType}, {Math.round(d.sizeBytes / 1024)} KB)</span></span>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => openDocument(d.id)}>Open</button>
                  </li>
                ))}
              </ul>
            )}
            <p className="tiny">Links are private and expire after a few minutes.</p>
          </section>
          {canDecide && (
            <div className="form-grid">
              <div className="input-wrapper"><label className="input-label" htmlFor="rv-reason">Reason, if sending back (the owner sees this)</label>
                <textarea id="rv-reason" className="input-field" rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. The shop photo does not show the sign board." /></div>
              <div className="input-wrapper"><label className="input-label" htmlFor="rv-note">Internal note (optional)</label>
                <input id="rv-note" className="input-field" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></div>
            </div>
          )}
          {v.status === 'verified' && (
            <ReasonForm id="rv-revoke" label="Revoke verification — the store is taken off CPSE until it is verified again (the owner sees this)" placeholder="e.g. The licence shown has expired."
              submitLabel="Revoke verification" busy={revoke.isPending} onSubmit={(why) => revoke.mutate(why)} />
          )}
          {v.events.length > 0 && (
            <section>
              <h3 className="admin-section-title">History</h3>
              <ol className="tiny">{v.events.map((e, i) => <li key={i}>{formatDateTime(e.at)} — {e.label} ({e.actor}){e.reason ? `: ${e.reason}` : ''}</li>)}</ol>
            </section>
          )}
        </div>
      )}
    </Modal>
  );
}

// ── Stores ──────────────────────────────────────────────────────────────────

function SearchBox({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (value: string) => void }) {
  return (
    <div className="input-wrapper" style={{ flex: 1, minWidth: 220 }}>
      <label className="input-label" htmlFor={id}>{label}</label>
      <div className="input-with-icon"><IconSearch size={16} /><input id={id} className="input-field" value={value} onChange={(e) => onChange(e.target.value)} /></div>
    </div>
  );
}

function StoresPage() {
  const [search, setSearch] = useState('');
  const [verification, setVerification] = useState('');
  const [published, setPublished] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['admin-stores', search.trim(), verification, published, page],
    queryFn: () => adminApi.stores({ search: search.trim() || undefined, verification: verification || undefined, published: published || undefined, page }),
  });
  const rows = query.data?.data.stores ?? [];
  return (
    <div>
      <PageHeader title="Stores" subtitle="Every store on CPSE, live or not." />
      <div className="filters-bar">
        <SearchBox id="st-search" label="Name, link or city" value={search} onChange={(v) => { setSearch(v); setPage(1); }} />
        <div className="input-wrapper">
          <label className="input-label" htmlFor="st-ver">Verification</label>
          <select id="st-ver" className="input-field" value={verification} onChange={(e) => { setVerification(e.target.value); setPage(1); }}>
            <option value="">Any</option><option value="pending">Waiting for review</option><option value="verified">Verified</option><option value="rejected">Sent back</option><option value="not_submitted">Not submitted</option>
          </select>
        </div>
        <div className="input-wrapper">
          <label className="input-label" htmlFor="st-pub">Live</label>
          <select id="st-pub" className="input-field" value={published} onChange={(e) => { setPublished(e.target.value); setPage(1); }}>
            <option value="">Any</option><option value="yes">Live</option><option value="no">Not live</option>
          </select>
        </div>
      </div>
      {query.isLoading ? <AdminLoadingSkeleton /> : query.error ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : rows.length === 0 ? (
        <EmptyState icon={<IconStore size={32} />} title="No stores match" />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Store</th><th>Owner</th><th>City</th><th>Verification</th><th>Live</th><th /></tr></thead>
            <tbody>{rows.map((r: AdminStoreRow) => (
              <tr key={r.id}>
                <td>{r.name}<div className="tiny mono">{r.slug}</div></td>
                <td>{r.owner?.email ?? '—'}{r.owner?.isSuspended && <div><span className="badge badge-danger">Suspended</span></div>}</td>
                <td>{r.city ?? '—'}</td>
                <td><span className={`badge ${STATUS_BADGE[r.verificationStatus]}`}>{r.verificationLabel}</span>{r.publishRequestedAt && !r.isPublished && <div className="tiny">Goes live on approval</div>}</td>
                <td>{r.isPublished ? <span className="badge badge-success">Live</span> : <span className="badge badge-neutral">Not live</span>}</td>
                <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(r.id)}>Open</button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <Pagination meta={query.data?.meta} onPage={setPage} />
      {open && <StoreModal storeId={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

const MISSING_LABELS: Record<string, string> = { address: 'address', phone: 'phone', openingHours: 'opening hours', fulfilment: 'pickup or delivery', verification: 'verification' };

function StoreModal({ storeId, onClose }: { storeId: string; onClose: () => void }) {
  const can = useCan();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [reviewing, setReviewing] = useState(false);
  const [account, setAccount] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['admin-store', storeId], queryFn: () => adminApi.store(storeId) });
  const unpublish = useMutation({
    mutationFn: (reason: string) => adminApi.unpublishStore(storeId, reason),
    onSuccess: (data) => {
      queryClient.setQueryData(['admin-store', storeId], data);
      for (const key of ['admin-stores', 'admin-overview', 'admin-log']) queryClient.invalidateQueries({ queryKey: [key] });
      showToast(`${data.store.name} was taken off CPSE. The owner has been told why.`, 'success');
    },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const d = query.data;
  return (
    <Modal title={d ? d.store.name : 'Store'} size="lg" onClose={onClose} busy={unpublish.isPending}>
      {query.isLoading ? <Spinner /> : query.error || !d ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : (
        <div className="stack">
          <dl className="kv">
            <dt>Link</dt><dd className="mono">/store/{d.store.slug}</dd>
            <dt>Live</dt><dd>{d.store.isPublished ? <span className="badge badge-success">Live</span> : <span className="badge badge-neutral">Not live</span>}</dd>
            <dt>Verification</dt><dd><span className={`badge ${STATUS_BADGE[d.store.verificationStatus]}`}>{d.store.verificationLabel}</span></dd>
            <dt>Owner</dt><dd>{d.store.owner ? <button type="button" className="btn-link" onClick={() => setAccount(d.store.owner!.id)}>{d.store.owner.email}</button> : '—'}{d.store.owner?.isSuspended && <> <span className="badge badge-danger">Suspended</span></>}</dd>
            <dt>Contact</dt><dd>{[d.store.phone, d.store.email].filter(Boolean).join(' · ') || '—'}</dd>
            <dt>Address</dt><dd>{d.store.address || '—'}</dd>
            <dt>Products</dt><dd>{d.counts.products}</dd>
            <dt>Orders</dt><dd>{d.counts.orders} ({d.counts.ordersLast30Days} in the last 30 days)</dd>
            {!d.store.isPublished && <><dt>Before it can go live</dt><dd>{d.store.missingForPublish.length ? d.store.missingForPublish.map((m) => MISSING_LABELS[m] ?? m).join(', ') : 'Nothing — the owner can publish'}</dd></>}
          </dl>
          {can('stores.review') && <div><button type="button" className="btn btn-secondary btn-sm" onClick={() => setReviewing(true)}>Open verification</button></div>}
          {d.store.isPublished && can('stores.unpublish') && (
            <ReasonForm id="st-down" label="Take this store off CPSE — customers stop seeing it; open orders carry on; the owner sees your reason" placeholder="e.g. Selling items that are not allowed."
              submitLabel="Take off CPSE" busy={unpublish.isPending} onSubmit={(reason) => unpublish.mutate(reason)} />
          )}
          <section>
            <h3 className="admin-section-title">Admin actions on this store</h3>
            <ActionList actions={d.actions} />
          </section>
        </div>
      )}
      {reviewing && d && <ReviewModal storeId={storeId} name={d.store.name} onClose={() => { setReviewing(false); query.refetch(); }} />}
      {account && <AccountModal accountId={account} onClose={() => setAccount(null)} />}
    </Modal>
  );
}

// ── Accounts ────────────────────────────────────────────────────────────────

function AccountsPage() {
  const [kind, setKind] = useState<'all' | 'customer' | 'merchant'>('all');
  const [status, setStatus] = useState('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['admin-accounts', kind, status, search.trim(), page],
    queryFn: () => adminApi.accounts({ kind, status, search: search.trim() || undefined, page }),
  });
  const rows = query.data?.data.accounts ?? [];
  return (
    <div>
      <PageHeader title="Accounts" subtitle="Customers and shop owners. Suspending an account stops it signing in anywhere." />
      <SubTabs value={kind} onChange={(v) => { setKind(v); setPage(1); }} options={[{ value: 'all', label: 'Everyone' }, { value: 'customer', label: 'Customers' }, { value: 'merchant', label: 'Shop owners' }]} />
      <div className="filters-bar">
        <SearchBox id="ac-search" label="Email, name or phone" value={search} onChange={(v) => { setSearch(v); setPage(1); }} />
        <div className="input-wrapper">
          <label className="input-label" htmlFor="ac-status">Status</label>
          <select id="ac-status" className="input-field" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="all">Any</option><option value="active">Active</option><option value="suspended">Suspended</option>
          </select>
        </div>
      </div>
      {query.isLoading ? <AdminLoadingSkeleton /> : query.error ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : rows.length === 0 ? (
        <EmptyState icon={<IconUser size={32} />} title="No accounts match" />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Account</th><th>Type</th><th>Stores</th><th>Orders</th><th>Joined</th><th>Status</th><th /></tr></thead>
            <tbody>{rows.map((a) => (
              <tr key={a.id}>
                <td>{a.name ?? '—'}<div className="tiny">{a.email}{a.phone ? ` · ${a.phone}` : ''}</div></td>
                <td>{ACCOUNT_TYPE[a.type]}</td>
                <td>{a.storeCount}</td>
                <td>{a.orderCount}</td>
                <td className="tiny">{formatDateTime(a.createdAt)}</td>
                <td>{a.isSuspended ? <span className="badge badge-danger">Suspended</span> : <span className="badge badge-success">Active</span>}</td>
                <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(a.id)}>Open</button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <Pagination meta={query.data?.meta} onPage={setPage} />
      {open && <AccountModal accountId={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function AccountModal({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  const can = useCan();
  const me = useAdmin();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['admin-account', accountId], queryFn: () => adminApi.account(accountId) });
  const change = useMutation({
    mutationFn: ({ suspend, reason }: { suspend: boolean; reason: string }) => (suspend ? adminApi.suspend(accountId, reason) : adminApi.reinstate(accountId, reason)),
    onSuccess: (data) => {
      queryClient.setQueryData(['admin-account', accountId], data);
      for (const key of ['admin-accounts', 'admin-overview', 'admin-log', 'admin-stores']) queryClient.invalidateQueries({ queryKey: [key] });
      showToast(data.account.isSuspended ? `${data.account.email} is suspended and signed out everywhere.` : `${data.account.email} can sign in again.`, 'success');
    },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const d = query.data;
  return (
    <Modal title={d ? d.account.name ?? d.account.email : 'Account'} size="lg" onClose={onClose} busy={change.isPending}>
      {query.isLoading ? <Spinner /> : query.error || !d ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : (
        <div className="stack">
          {d.account.isSuspended && <div className="alert-strip alert-strip-warning">Suspended {d.account.suspendedAt ? formatDateTime(d.account.suspendedAt) : ''}: {d.account.suspendedReason}</div>}
          <dl className="kv">
            <dt>Email</dt><dd>{d.account.email}</dd>
            <dt>Phone</dt><dd>{d.account.phone ?? '—'}</dd>
            <dt>Type</dt><dd>{ACCOUNT_TYPE[d.account.type]}</dd>
            <dt>Joined</dt><dd>{formatDateTime(d.account.createdAt)}</dd>
            <dt>Orders placed</dt><dd>{d.account.orderCount}</dd>
          </dl>
          {d.stores.length > 0 && (
            <section>
              <h3 className="admin-section-title">Stores</h3>
              <ul className="admin-plain-list">{d.stores.map((s) => (
                <li key={s.id}>{s.name} <span className={`badge ${STATUS_BADGE[s.verificationStatus]}`}>{s.verificationLabel}</span> {s.isPublished ? <span className="badge badge-success">Live</span> : null}</li>
              ))}</ul>
            </section>
          )}
          {d.account.type !== 'admin' && d.account.id !== me.id && can('accounts.suspend') && (
            d.account.isSuspended
              ? <ReasonForm id="ac-reinstate" label="Reinstate — why is this account allowed back?" submitLabel="Reinstate account" danger={false} busy={change.isPending} onSubmit={(reason) => change.mutate({ suspend: false, reason })} />
              : <ReasonForm id="ac-suspend" label={`Suspend — the account is signed out and cannot sign in${d.account.type === 'merchant' ? '; its stores stay as they are (take them off separately if needed)' : ''}. The person sees your reason.`}
                  placeholder="e.g. Repeated fake orders." submitLabel="Suspend account" busy={change.isPending} onSubmit={(reason) => change.mutate({ suspend: true, reason })} />
          )}
          {d.account.type === 'admin' && <p className="tiny">Admin accounts cannot be suspended.</p>}
          <section>
            <h3 className="admin-section-title">Admin actions on this account</h3>
            <ActionList actions={d.actions} />
          </section>
        </div>
      )}
    </Modal>
  );
}

// ── Activity log ────────────────────────────────────────────────────────────

function LogPage() {
  const [targetType, setTargetType] = useState<'' | 'store' | 'account' | 'admin'>('');
  const [page, setPage] = useState(1);
  const query = useQuery({ queryKey: ['admin-log', targetType, page], queryFn: () => adminApi.log({ targetType: targetType || undefined, page }) });
  return (
    <div>
      <PageHeader title="Activity log" subtitle="Every admin decision, who made it and why. Entries cannot be edited or deleted." />
      <SubTabs value={targetType} onChange={(v) => { setTargetType(v); setPage(1); }} options={[{ value: '', label: 'Everything' }, { value: 'store', label: 'Stores' }, { value: 'account', label: 'Accounts' }, { value: 'admin', label: 'Admin changes' }]} />
      {query.isLoading ? <AdminLoadingSkeleton /> : query.error ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : (
        <ActionList actions={query.data?.data.actions ?? []} empty="No admin actions yet." />
      )}
      <Pagination meta={query.data?.meta} onPage={setPage} />
    </div>
  );
}

// ── Escalated support ───────────────────────────────────────────────────────

function SupportQueue() {
  const [openId, setOpenId] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['admin-support'], queryFn: () => adminApi.escalated(), refetchInterval: 60_000 });
  const rows = query.data?.conversations ?? [];
  return (
    <div>
      <PageHeader title="Escalated support" subtitle="Conversations a shop did not answer in time, or a customer asked us to step in." />
      {query.isLoading ? <AdminLoadingSkeleton /> : query.error ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : rows.length === 0 ? (
        <EmptyState icon={<IconClipboard size={32} />} title="No escalations" description="Nothing needs platform support right now." />
      ) : (
        <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
          {rows.map((c) => (
            <li key={c.id}>
              <button type="button" className="card card-sm" style={{ width: '100%', textAlign: 'left', cursor: 'pointer' }} onClick={() => setOpenId(c.id)}>
                <div className="row-between"><strong>{c.subject}</strong><span className="badge badge-danger">{c.statusLabel}</span></div>
                <div className="tiny">{c.kindLabel}{c.store?.name ? ` · ${c.store.name}` : ''}{c.order?.orderNumber ? ` · order ${c.order.orderNumber}` : ''} · {formatDateTime(c.lastMessageAt)}</div>
              </button>
            </li>
          ))}
        </ul>
      )}
      {openId && <SupportThread id={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}

function SupportThread({ id, onClose }: { id: string; onClose: () => void }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const thread = useQuery({ queryKey: ['admin-thread', id], queryFn: () => adminApi.conversation(id) });
  const reply = useMutation({
    mutationFn: (resolve: boolean) => adminApi.reply(id, text.trim(), resolve),
    onSuccess: (data) => {
      setText('');
      queryClient.setQueryData(['admin-thread', id], data);
      queryClient.invalidateQueries({ queryKey: ['admin-support'] });
      showToast(data.conversation.status === 'resolved' ? 'Replied and resolved.' : 'Reply sent to the customer and the shop.', 'success');
    },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const c = thread.data?.conversation;
  return (
    <Modal title={c?.subject ?? 'Conversation'} size="lg" onClose={onClose} busy={reply.isPending}
      footer={c && c.status !== 'resolved' ? (
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
          <button type="button" className="btn btn-secondary" disabled={!text.trim() || reply.isPending} onClick={() => reply.mutate(true)}>Reply & resolve</button>
          <button type="button" className="btn btn-primary" disabled={!text.trim() || reply.isPending} onClick={() => reply.mutate(false)}>Send</button>
        </>
      ) : undefined}>
      {thread.isLoading ? <Spinner /> : thread.error ? <ErrorState error={thread.error} onRetry={() => thread.refetch()} /> : c && (
        <>
          <p className="tiny">{c.kindLabel}{c.store?.name ? ` · ${c.store.name}` : ''}{c.customer?.name ? ` · ${c.customer.name}` : ''} · {c.statusLabel}</p>
          <div className="chat">
            {(c.messages ?? []).map((m) => (
              <div key={m.id} className={`chat__msg chat__msg--${m.from === 'admin' ? 'mine' : m.from === 'system' ? 'system' : 'theirs'}`}>
                <strong>{m.from === 'customer' ? 'Customer' : m.from === 'merchant' ? 'Shop' : m.from === 'admin' ? 'Support' : ''}{m.from !== 'system' ? ': ' : ''}</strong>{m.body}
                <div className="tiny">{formatDateTime(m.at)}</div>
              </div>
            ))}
          </div>
          {c.status !== 'resolved' && (
            <div style={{ marginTop: 'var(--space-3)' }}>
              <label className="input-label" htmlFor="admin-reply">Reply as platform support</label>
              <textarea id="admin-reply" className="input-field" rows={3} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} />
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

// ── Rewards (CPSE coins) ────────────────────────────────────────────────────

const SHOP_TYPE_LABELS: Record<string, string> = {
  grocery: 'Grocery / Kirana', dairy: 'Dairy / Milk booth', fruits_vegetables: 'Fruits & Vegetables', meat_fish: 'Meat, Fish & Eggs',
  bakery: 'Bakery & Sweets', restaurant: 'Restaurant / Café', pharmacy: 'Pharmacy / Chemist', beauty: 'Beauty & Cosmetics',
  clothing: 'Clothing', footwear: 'Footwear', electronics: 'Electronics & Mobile', hardware: 'Hardware & Paints',
  home_kitchen: 'Home & Kitchen', stationery: 'Stationery & Books', toys_gifts: 'Toys & Gifts', pet_supplies: 'Pet Supplies',
  general: 'General store', other: 'Other',
};

function FinanceRoute() {
  const can = useCan();
  return <FinancePage canRecord={can('payouts.manage')} />;
}

/** Rules for earning CPSE coins, what is outstanding, and every customer's wallet. */
function DeliveryRoute() {
  const can = useCan();
  return <DeliveryPage can={can} />;
}

function AlertsRoute() {
  const can = useCan();
  return <AlertsPage can={can} />;
}

function GoogleRoute() {
  const can = useCan();
  return <GooglePage can={can} />;
}

function RidersRoute() {
  const can = useCan();
  return <RidersPage can={can} />;
}

function RewardsPage() {
  const can = useCan();
  const [tab, setTab] = useState<'rules' | 'cities' | 'wallets' | 'vouchers' | 'coupons' | 'campaigns' | 'referrals' | 'analytics'>('rules');
  return (
    <div>
      <PageHeader title="Rewards" subtitle="CPSE coins: one wallet per customer, across every shop. Shops' own points are separate." />
      <SubTabs value={tab} onChange={setTab} options={[{ value: 'rules', label: 'Rules & summary' }, { value: 'cities', label: 'Rules by city' }, { value: 'wallets', label: 'Customer wallets' }, { value: 'vouchers', label: 'Brand vouchers' }, { value: 'coupons', label: 'CPSE coupons' }, { value: 'campaigns', label: 'Coin campaigns' }, { value: 'referrals', label: 'Referrals' }, { value: 'analytics', label: 'Analytics' }]} />
      {tab === 'rules' ? <RewardRules /> : tab === 'cities' ? <CityRules canConfigure={can('rewards.configure')} /> : tab === 'wallets' ? <RewardWallets /> : tab === 'vouchers' ? <RewardVouchers /> : tab === 'coupons' ? <PlatformCoupons can={can} shopTypes={SHOP_TYPE_LABELS} /> : tab === 'campaigns' ? (
        <CoinCampaigns
          queryKey={['admin-coin-campaigns']}
          load={() => adminApi.coinCampaigns()}
          create={can('rewards.configure') ? (body) => adminApi.createCoinCampaign(body) : undefined}
          update={(id, body) => adminApi.updateCoinCampaign(id, body)}
          canEdit={(c) => can('rewards.configure') && c.fundedBy === 'cpse'}
          canToggle={() => can('rewards.configure')}
          canApprove={(c) => can('rewards.configure') && c.fundedBy === 'shop'}
          shopTypes={SHOP_TYPE_LABELS}
          intro="CPSE campaigns give extra coins at every shop, or the kinds and cities you choose; CPSE pays. Shops' own campaigns are listed too: they give nothing until you approve them (the shop owes CPSE for the coins: record what it pays in Finance), and you can switch them off."
        />
      ) : tab === 'analytics' ? <RewardAnalyticsView shopTypes={SHOP_TYPE_LABELS} /> : <Referrals can={can} />}
    </div>
  );
}

const blankable = (value: string) => (value.trim() === '' ? null : Number(value));

function RewardRules() {
  const can = useCan();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['admin-reward-settings'], queryFn: () => adminApi.rewardSettings() });
  const summary = useQuery({ queryKey: ['admin-reward-summary'], queryFn: () => adminApi.rewardSummary() });
  const [form, setForm] = useState<Record<string, string | boolean | string[]> | null>(null);

  useEffect(() => {
    const s = settings.data?.settings;
    if (!s || form) return;
    setForm({
      isActive: s.isActive,
      earnCoinsPer100: String(s.earnCoinsPer100),
      // 100 coins are worth ₹X ⇔ one coin is worth X paise.
      valuePer100: String(s.coinValuePaise),
      minOrder: s.minOrderPaiseToEarn ? String(s.minOrderPaiseToEarn / 100) : '',
      maxCoinsPerOrder: s.maxCoinsPerOrder == null ? '' : String(s.maxCoinsPerOrder),
      firstOrderBonus: String(s.firstOrderBonus),
      milestoneOrders: s.milestoneOrders == null ? '' : String(s.milestoneOrders),
      milestoneBonus: s.milestoneOrders == null ? '' : String(s.milestoneBonus),
      pendingDays: String(s.pendingDays),
      expiryDays: s.expiryDays == null ? '' : String(s.expiryDays),
      excluded: s.excludedShopCategories,
      redemptionEnabled: s.redemptionEnabled,
      minRedeemCoins: String(s.minRedeemCoins),
      maxRedeemPercent: String(s.maxRedeemPercent),
      maxRedeemCoinsPerOrder: s.maxRedeemCoinsPerOrder == null ? '' : String(s.maxRedeemCoinsPerOrder),
      maxRedeemRupees: s.maxRedeemPaisePerOrder == null ? '' : String(s.maxRedeemPaisePerOrder / 100),
      minOrderToRedeem: s.minOrderPaiseToRedeem ? String(s.minOrderPaiseToRedeem / 100) : '',
      coinsStackWithCoupons: s.coinsStackWithCoupons,
      vouchersEnabled: s.vouchersEnabled,
      maxVouchersPerDay: s.maxVouchersPerDay == null ? '' : String(s.maxVouchersPerDay),
      referralEnabled: s.referralEnabled,
      referrerBonus: String(s.referrerBonus),
      refereeBonus: String(s.refereeBonus),
      referralMinOrder: s.referralMinOrderPaise ? String(s.referralMinOrderPaise / 100) : '',
      maxReferralsPerCustomer: s.maxReferralsPerCustomer == null ? '' : String(s.maxReferralsPerCustomer),
    });
  }, [settings.data, form]);

  const save = useMutation({
    mutationFn: (body: Partial<RewardSettings>) => adminApi.saveRewardSettings(body),
    onSuccess: ({ settings: saved }) => {
      queryClient.setQueryData(['admin-reward-settings'], { settings: saved });
      queryClient.invalidateQueries({ queryKey: ['admin-reward-summary'] });
      queryClient.invalidateQueries({ queryKey: ['admin-log'] });
      setForm(null);
      showToast(saved.isActive ? 'Saved. Customers earn coins with these rules from now on.' : 'Saved. The programme is off: no new coins are given.', 'success');
    },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });

  if (settings.isLoading || !form) return settings.error ? <ErrorState error={settings.error} onRetry={() => settings.refetch()} /> : <Spinner large />;
  const set = (key: string, value: string | boolean | string[]) => setForm({ ...form, [key]: value });
  const num = (key: string) => String(form[key]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const milestoneOrders = blankable(num('milestoneOrders'));
    save.mutate({
      isActive: Boolean(form.isActive),
      earnCoinsPer100: Number(num('earnCoinsPer100')),
      coinValuePaise: Number(num('valuePer100')),
      minOrderPaiseToEarn: Math.round(Number(num('minOrder') || '0') * 100),
      maxCoinsPerOrder: blankable(num('maxCoinsPerOrder')),
      firstOrderBonus: Number(num('firstOrderBonus')),
      milestoneOrders,
      milestoneBonus: milestoneOrders == null ? 0 : Number(num('milestoneBonus') || '0'),
      pendingDays: Number(num('pendingDays')),
      expiryDays: blankable(num('expiryDays')),
      excludedShopCategories: form.excluded as string[],
      redemptionEnabled: Boolean(form.redemptionEnabled),
      minRedeemCoins: Number(num('minRedeemCoins') || '0'),
      maxRedeemPercent: Number(num('maxRedeemPercent') || '0'),
      maxRedeemCoinsPerOrder: blankable(num('maxRedeemCoinsPerOrder')),
      maxRedeemPaisePerOrder: num('maxRedeemRupees').trim() === '' ? null : Math.round(Number(num('maxRedeemRupees')) * 100),
      minOrderPaiseToRedeem: Math.round(Number(num('minOrderToRedeem') || '0') * 100),
      coinsStackWithCoupons: Boolean(form.coinsStackWithCoupons),
      vouchersEnabled: Boolean(form.vouchersEnabled),
      maxVouchersPerDay: blankable(num('maxVouchersPerDay')),
      referralEnabled: Boolean(form.referralEnabled),
      referrerBonus: Number(num('referrerBonus') || '0'),
      refereeBonus: Number(num('refereeBonus') || '0'),
      referralMinOrderPaise: Math.round(Number(num('referralMinOrder') || '0') * 100),
      maxReferralsPerCustomer: blankable(num('maxReferralsPerCustomer')),
    });
  };

  const sm = summary.data?.summary;
  const Tile = ({ label, value }: { label: string; value: string | number }) => (
    <div className="metric-tile"><div className="metric__label">{label}</div><div className="metric__value">{value}</div></div>
  );
  const field = (key: string, label: string, hint?: string, extra: Record<string, string | number> = {}) => (
    <div className="input-wrapper">
      <label className="input-label" htmlFor={`rw-${key}`}>{label}</label>
      <input id={`rw-${key}`} className="input-field" inputMode="numeric" value={num(key)} onChange={(e) => set(key, e.target.value)} {...extra} />
      {hint && <p className="tiny">{hint}</p>}
    </div>
  );

  return (
    <div className="stack">
      <section>
        <h2 className="admin-section-title">Coins right now</h2>
        {summary.isLoading ? <Spinner /> : summary.error || !sm ? <ErrorState error={summary.error} onRetry={() => summary.refetch()} /> : (
          <div className="metric-grid">
            <Tile label="Given (orders and bonuses)" value={sm.issued} />
            <Tile label="Outstanding" value={sm.outstanding} />
            <Tile label="Worth today (liability)" value={formatPaise(sm.liabilityPaise)} />
            <Tile label="Taken back after refunds" value={sm.reversed} />
            <Tile label="Expired" value={sm.expired} />
            <Tile label="Used at shops" value={sm.redeemed} />
            <Tile label="Added / removed by admins" value={`+${sm.adjustedIn} / −${sm.adjustedOut}`} />
            <Tile label="Wallets" value={sm.wallets} />
          </div>
        )}
      </section>

      <section>
        <h2 className="admin-section-title">Earning rules</h2>
        <form className="card rewards-form" onSubmit={submit}>
          <label className="switch rewards-switch">
            <input type="checkbox" className="switch-input" checked={Boolean(form.isActive)} onChange={(e) => set('isActive', e.target.checked)} />
            <span className="switch-slider" />
            <span>Programme on: customers earn coins on completed orders</span>
          </label>
          <div className="rewards-grid">
            {field('earnCoinsPer100', 'Coins per ₹100 spent', 'On items after discounts; not delivery or GST.')}
            {field('valuePer100', 'Value of 100 coins (₹)', 'What coins are worth at checkout and for vouchers.')}
            {field('minOrder', 'Minimum order to earn (₹)', 'Blank or 0 = any order.')}
            {field('maxCoinsPerOrder', 'Most coins from one order', 'Blank = no limit.')}
            {field('firstOrderBonus', "Bonus on a customer's first completed order")}
            {field('milestoneOrders', 'Milestone: bonus on the Nth completed order', 'Blank = no milestone. 2 or more.')}
            {field('milestoneBonus', 'Milestone bonus (coins)')}
            {field('pendingDays', 'Days before earned coins can be used', 'The return window. 0 = straight away; at most 90.')}
            {field('expiryDays', 'Coins expire after (days)', 'Blank = never. 30 to 3650.')}
          </div>
          <h3 className="admin-section-title">Spending coins at checkout</h3>
          <label className="switch rewards-switch">
            <input type="checkbox" className="switch-input" checked={Boolean(form.redemptionEnabled)} onChange={(e) => set('redemptionEnabled', e.target.checked)} />
            <span className="switch-slider" />
            <span>Customers can use coins for a discount at shops that take part</span>
          </label>
          <div className="rewards-grid">
            {field('maxRedeemPercent', 'Coins can pay for up to (% of the items)', 'After any coupon and shop points. 0–100.')}
            {field('minRedeemCoins', 'Fewest coins used at a time')}
            {field('maxRedeemCoinsPerOrder', 'Most coins on one order', 'Blank = no limit.')}
            {field('maxRedeemRupees', 'Biggest coin discount on one order (₹)', 'Blank = no limit.')}
            {field('minOrderToRedeem', 'Minimum order to use coins (₹)', 'Blank or 0 = any order.')}
          </div>
          <label className="switch rewards-switch">
            <input type="checkbox" className="switch-input" checked={Boolean(form.coinsStackWithCoupons)} onChange={(e) => set('coinsStackWithCoupons', e.target.checked)} />
            <span className="switch-slider" />
            <span>Coins can be used together with a coupon</span>
          </label>
          <h3 className="admin-section-title">Brand vouchers</h3>
          <label className="switch rewards-switch">
            <input type="checkbox" className="switch-input" checked={Boolean(form.vouchersEnabled)} onChange={(e) => set('vouchersEnabled', e.target.checked)} />
            <span className="switch-slider" />
            <span>Customers can swap coins for brand gift vouchers</span>
          </label>
          <div className="rewards-grid">
            {field('maxVouchersPerDay', 'Most vouchers per customer per day', 'Blank = no limit. 1–100.')}
          </div>
          <h3 className="admin-section-title">Referrals</h3>
          <label className="switch rewards-switch">
            <input type="checkbox" className="switch-input" checked={Boolean(form.referralEnabled)} onChange={(e) => set('referralEnabled', e.target.checked)} />
            <span className="switch-slider" />
            <span>Customers earn coins for inviting friends</span>
          </label>
          <div className="rewards-grid">
            {field('referrerBonus', 'Coins for the customer who invited')}
            {field('refereeBonus', 'Coins for the new customer')}
            {field('referralMinOrder', "Friend's first order at least (₹)", 'Blank or 0 = any order.')}
            {field('maxReferralsPerCustomer', 'Most friends one customer can invite', 'Blank = no limit.')}
          </div>
          <fieldset className="rewards-exclude">
            <legend className="input-label">Shop types that do not earn or take coins</legend>
            <div className="rewards-chips">
              {Object.entries(SHOP_TYPE_LABELS).map(([value, label]) => {
                const on = (form.excluded as string[]).includes(value);
                return (
                  <label key={value} className={`starter-chip${on ? ' is-on' : ''}`}>
                    <input type="checkbox" checked={on} onChange={() => set('excluded', on ? (form.excluded as string[]).filter((v) => v !== value) : [...(form.excluded as string[]), value])} />
                    {label}
                  </label>
                );
              })}
            </div>
          </fieldset>
          {can('rewards.configure') ? (
            <div className="rewards-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setForm(null)} disabled={save.isPending}>Undo changes</button>
              <button type="submit" className="btn btn-primary" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save rules'}</button>
            </div>
          ) : <p className="tiny">Your role can see the rules but not change them.</p>}
          <p className="tiny">Every change is recorded in the activity log with the old and new values.</p>
        </form>
      </section>
    </div>
  );
}

function RewardWallets() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['admin-reward-wallets', search.trim(), page],
    queryFn: () => adminApi.rewardWallets({ search: search.trim() || undefined, page }),
  });
  const rows = query.data?.data.wallets ?? [];
  return (
    <div>
      <div className="filters-bar">
        <SearchBox id="rw-search" label="Customer email, name or phone" value={search} onChange={(v) => { setSearch(v); setPage(1); }} />
      </div>
      {query.isLoading ? <Spinner large /> : query.error ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : rows.length === 0 ? (
        <EmptyState icon={<IconUser size={32} />} title={search ? 'No customers match' : 'No wallets yet'} description={search ? undefined : 'Wallets appear when a customer first earns coins.'} />
      ) : (
        <div className="table-container table-scroll">
          <table className="table">
            <thead><tr><th>Customer</th><th>Usable</th><th>Pending</th><th>Earned</th><th>Redeeming</th><th /></tr></thead>
            <tbody>{rows.map(({ customer, wallet }) => (
              <tr key={customer.id}>
                <td>{customer.name ?? '—'}<div className="tiny">{customer.email}{customer.phone ? ` · ${customer.phone}` : ''}</div></td>
                <td className="numeric">{wallet.available}</td>
                <td className="numeric">{wallet.pending}</td>
                <td className="numeric">{wallet.lifetimeEarned}</td>
                <td>{wallet.redemptionSuspended ? <span className="badge badge-danger">Paused</span> : <span className="badge badge-success">Allowed</span>}</td>
                <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(customer.id)}>Open</button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <Pagination meta={query.data?.meta} onPage={setPage} />
      {open && <WalletModal customerId={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

const VOUCHER_STATUS: Record<string, { label: string; badge: string }> = {
  issued: { label: 'Issued', badge: 'badge-success' },
  issuing: { label: 'Issuing', badge: 'badge-warning' },
  failed: { label: 'Failed, coins returned', badge: 'badge-danger' },
};

/**
 * Brand vouchers bought with coins (migration 0053): which brands are on sale,
 * and every voucher order. Admins never see a voucher code.
 */
function RewardVouchers() {
  const can = useCan();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const summary = useQuery({ queryKey: ['admin-voucher-summary'], queryFn: () => adminApi.voucherSummary() });
  const brands = useQuery({ queryKey: ['admin-voucher-brands'], queryFn: () => adminApi.voucherBrands() });
  const orders = useQuery({
    queryKey: ['admin-voucher-orders', status, page],
    queryFn: () => adminApi.voucherOrders({ status: status || undefined, page }),
  });
  const refresh = () => {
    for (const k of ['admin-voucher-summary', 'admin-voucher-brands', 'admin-voucher-orders', 'admin-log']) queryClient.invalidateQueries({ queryKey: [k] });
  };
  const sync = useMutation({
    mutationFn: () => adminApi.syncVoucherBrands(),
    onSuccess: ({ sync: s }) => { refresh(); showToast(`Catalogue synced: ${s.added} new (switched off until you turn them on), ${s.updated} updated.`, 'success'); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const toggle = useMutation({
    mutationFn: (brand: VoucherBrand) => adminApi.updateVoucherBrand(brand.id, { isActive: !brand.isActive }),
    onSuccess: ({ brand }) => { refresh(); showToast(brand.isActive ? `${brand.name} is on sale.` : `${brand.name} is off sale.`, 'success'); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const check = useMutation({
    mutationFn: (id: string) => adminApi.checkVoucherOrder(id),
    onSuccess: ({ outcome }) => {
      refresh();
      showToast(outcome === 'issued' ? 'The provider issued it; the customer can see the code.' : outcome === 'failed' ? 'The provider did not issue it; the coins were returned.' : 'Still no answer from the provider. The job keeps checking.', 'success');
    },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });

  const Tile = ({ label, value }: { label: string; value: string | number }) => (
    <div className="metric-tile"><div className="metric__label">{label}</div><div className="metric__value">{value}</div></div>
  );
  const sm = summary.data?.summary;
  const list = brands.data?.brands ?? [];
  const rows = orders.data?.data.orders ?? [];
  return (
    <div className="stack">
      <section>
        <h2 className="admin-section-title">Vouchers so far</h2>
        {summary.isLoading ? <Spinner /> : summary.error || !sm ? <ErrorState error={summary.error} onRetry={() => summary.refetch()} /> : (
          <div className="metric-grid">
            <Tile label="Issued" value={sm.issued} />
            <Tile label="Value issued" value={formatPaise(sm.valueIssuedPaise)} />
            <Tile label="Coins spent on vouchers" value={sm.coinsSpent} />
            <Tile label="Waiting on the provider" value={sm.issuing} />
            <Tile label="Failed (coins returned)" value={sm.failed} />
          </div>
        )}
      </section>

      <section>
        <div className="rewards-bar">
          <h2 className="admin-section-title">Brands{brands.data ? ` · provider: ${brands.data.provider}` : ''}</h2>
          {can('vouchers.manage') && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={sync.isPending} onClick={() => sync.mutate()}>
              {sync.isPending ? 'Syncing…' : 'Sync catalogue'}
            </button>
          )}
        </div>
        {brands.isLoading ? <Spinner /> : brands.error ? <ErrorState error={brands.error} onRetry={() => brands.refetch()} /> : list.length === 0 ? (
          <EmptyState icon={<IconTag size={32} />} title="No brands yet" description={can('vouchers.manage') ? 'Sync the catalogue to load the provider’s brands. They arrive switched off.' : 'An admin who manages vouchers can load the catalogue.'} />
        ) : (
          <div className="table-container table-scroll">
            <table className="table">
              <thead><tr><th>Brand</th><th>Values</th><th>Provider</th><th>On sale</th></tr></thead>
              <tbody>{list.map((brand) => (
                <tr key={brand.id}>
                  <td>{brand.name}{brand.category ? <div className="tiny">{brand.category}</div> : null}</td>
                  <td className="numeric">{brand.denominationsPaise.map((p) => formatPaise(p)).join(', ')}</td>
                  <td>{brand.provider}</td>
                  <td>
                    {can('vouchers.manage') ? (
                      <label className="switch">
                        <input type="checkbox" className="switch-input" aria-label={`${brand.name} on sale`} checked={brand.isActive} disabled={toggle.isPending} onChange={() => toggle.mutate(brand)} />
                        <span className="switch-slider" />
                      </label>
                    ) : brand.isActive ? <span className="badge badge-success">On sale</span> : <span className="badge">Off</span>}
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>

      <section>
        <h2 className="admin-section-title">Voucher orders</h2>
        <div className="filters-bar">
          <div className="input-wrapper">
            <label className="input-label" htmlFor="vo-status">Status</label>
            <select id="vo-status" className="input-field" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
              <option value="">All</option>
              <option value="issuing">Waiting on the provider</option>
              <option value="issued">Issued</option>
              <option value="failed">Failed</option>
            </select>
          </div>
        </div>
        {orders.isLoading ? <Spinner /> : orders.error ? <ErrorState error={orders.error} onRetry={() => orders.refetch()} /> : rows.length === 0 ? (
          <EmptyState icon={<IconTag size={32} />} title="No voucher orders" description="They appear here when customers swap coins for vouchers." />
        ) : (
          <div className="table-container table-scroll">
            <table className="table">
              <thead><tr><th>When</th><th>Customer</th><th>Voucher</th><th>Coins</th><th>Status</th><th /></tr></thead>
              <tbody>{rows.map((order) => (
                <tr key={order.id}>
                  <td>{formatDateTime(order.createdAt)}</td>
                  <td>{order.customer.name ?? '—'}<div className="tiny">{order.customer.email ?? ''}</div></td>
                  <td>{order.brand.name} · {formatPaise(order.valuePaise)}{order.providerOrderRef ? <div className="tiny">Ref {order.providerOrderRef}</div> : null}</td>
                  <td className="numeric">{order.coins}</td>
                  <td>
                    <span className={`badge ${VOUCHER_STATUS[order.status]?.badge ?? ''}`}>{VOUCHER_STATUS[order.status]?.label ?? order.status}</span>
                    {order.failureReason ? <div className="tiny">{order.failureReason}</div> : null}
                  </td>
                  <td>
                    {order.status === 'issuing' && can('vouchers.manage') ? (
                      <button type="button" className="btn btn-secondary btn-sm" disabled={check.isPending} onClick={() => check.mutate(order.id)}>Ask provider now</button>
                    ) : null}
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        <Pagination meta={orders.data?.meta} onPage={setPage} />
      </section>
    </div>
  );
}

function WalletModal({ customerId, onClose }: { customerId: string; onClose: () => void }) {
  const can = useCan();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['admin-reward-wallet', customerId], queryFn: () => adminApi.rewardWallet(customerId) });
  const [direction, setDirection] = useState<'credit' | 'debit'>('credit');
  const [coins, setCoins] = useState('');
  const [reason, setReason] = useState('');
  // One key per intended adjustment: a double-click or a retry applies it once.
  const [key, setKey] = useState(() => crypto.randomUUID());

  const refresh = () => {
    for (const k of ['admin-reward-wallet', 'admin-reward-wallets', 'admin-reward-summary', 'admin-log']) queryClient.invalidateQueries({ queryKey: [k] });
  };
  const adjust = useMutation({
    mutationFn: () => adminApi.adjustCoins(customerId, { coins: (direction === 'credit' ? 1 : -1) * Number(coins), reason: reason.trim(), idempotencyKey: key }),
    onSuccess: () => {
      showToast(`${direction === 'credit' ? 'Added' : 'Removed'} ${coins} coins. Logged.`, 'success');
      setCoins(''); setReason(''); setKey(crypto.randomUUID());
      refresh();
    },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const suspension = useMutation({
    mutationFn: ({ suspend, why }: { suspend: boolean; why: string }) => (suspend ? adminApi.suspendRedemption(customerId, why) : adminApi.reinstateRedemption(customerId, why)),
    onSuccess: () => { showToast('Saved. Logged.', 'success'); refresh(); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });

  const d = query.data?.data;
  const valid = /^[1-9][0-9]{0,6}$/.test(coins) && reason.trim().length >= 3;
  return (
    <Modal title={d ? d.customer.name ?? d.customer.email ?? 'Wallet' : 'Wallet'} size="lg" onClose={onClose} busy={adjust.isPending || suspension.isPending}>
      {query.isLoading ? <Spinner /> : query.error || !d ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : (
        <div className="stack">
          <p className="tiny">{d.customer.email}{d.customer.phone ? ` · ${d.customer.phone}` : ''}</p>
          {d.wallet.redemptionSuspended && <div className="alert-strip alert-strip-warning">Using coins is paused: {d.wallet.redemptionSuspendedReason}</div>}
          <div className="metric-grid">
            {[['Usable', d.wallet.available], ['Pending', d.wallet.pending], ['Earned', d.wallet.lifetimeEarned], ['Used', d.wallet.lifetimeRedeemed], ['Expired', d.wallet.lifetimeExpired]].map(([label, value]) => (
              <div key={label as string} className="metric-tile"><div className="metric__label">{label}</div><div className="metric__value">{value}</div></div>
            ))}
          </div>

          {can('rewards.adjust') && <>
          <form className="admin-reason" onSubmit={(e) => { e.preventDefault(); if (valid) adjust.mutate(); }}>
            <span className="input-label">Add or remove coins (usable balance)</span>
            <div className="rewards-adjust">
              <select aria-label="Add or remove" className="input-field" value={direction} onChange={(e) => setDirection(e.target.value as 'credit' | 'debit')}>
                <option value="credit">Add</option>
                <option value="debit">Remove</option>
              </select>
              <input aria-label="Coins" className="input-field" inputMode="numeric" placeholder="Coins" value={coins} onChange={(e) => setCoins(e.target.value.trim())} />
            </div>
            <label className="input-label" htmlFor="rw-reason">Reason (the customer sees it in their history)</label>
            <textarea id="rw-reason" className="input-field" rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Goodwill for a late delivery" />
            <div><button type="submit" className={`btn ${direction === 'credit' ? 'btn-primary' : 'btn-danger'} btn-sm`} disabled={!valid || adjust.isPending}>
              {adjust.isPending ? 'Working…' : direction === 'credit' ? `Add ${coins || ''} coins` : `Remove ${coins || ''} coins`}
            </button></div>
          </form>

          {d.wallet.redemptionSuspended
            ? <ReasonForm id="rw-reinstate" label="Allow using coins again — why?" submitLabel="Allow using coins" danger={false} busy={suspension.isPending} onSubmit={(why) => suspension.mutate({ suspend: false, why })} />
            : <ReasonForm id="rw-suspend" label="Pause using coins (they still earn). Use when fraud is suspected." submitLabel="Pause using coins" busy={suspension.isPending} onSubmit={(why) => suspension.mutate({ suspend: true, why })} />}
          </>}

          <section>
            <h3 className="admin-section-title">History</h3>
            {d.entries.length === 0 ? <p className="muted">No coins yet.</p> : (
              <ul className="admin-log">
                {d.entries.map((e: RewardEntry) => (
                  <li key={e.id}>
                    <div><strong>{e.change > 0 ? `+${e.change}` : e.change < 0 ? `−${Math.abs(e.change)}` : `${e.coins} pending`}</strong> · {e.reason}{e.byAdmin ? ' · by an admin' : ''}</div>
                    <div className="tiny">{e.store?.name ? `${e.store.name} · ` : ''}{e.order?.orderNumber ? `${e.order.orderNumber} · ` : ''}{formatDateTime(e.at)} · usable after: {e.availableAfter}</div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </Modal>
  );
}

// ── Admins (super admins only) ──────────────────────────────────────────────

function AdminsPage() {
  const me = useAdmin();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['admin-team'], queryFn: () => adminApi.team() });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('support');
  const [editing, setEditing] = useState<string | null>(null);
  const done = (message: string) => (data: Awaited<ReturnType<typeof adminApi.team>>) => {
    queryClient.setQueryData(['admin-team'], data);
    queryClient.invalidateQueries({ queryKey: ['admin-log'] });
    showToast(message, 'success');
  };
  const add = useMutation({
    mutationFn: () => adminApi.addAdmin(email.trim(), role),
    onSuccess: (data) => { done(`${email.trim()} is now an admin.`)(data); setEmail(''); },
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const t = query.data;
  const editingRow = t?.admins.find((a) => a.id === editing) ?? null;
  return (
    <div>
      <PageHeader title="Admins" subtitle="Who can use this portal, and what each role allows. Every change is logged." />
      {query.isLoading ? <Spinner large /> : query.error || !t ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : (
        <div className="stack">
          <div className="table-container table-scroll">
            <table className="table">
              <thead><tr><th>Admin</th><th>Role</th><th>Since</th><th /></tr></thead>
              <tbody>{t.admins.map((a) => (
                <tr key={a.id}>
                  <td>{a.fullName ?? '—'}<div className="tiny">{a.email}</div></td>
                  <td><span className="badge badge-neutral">{a.roleLabel}</span></td>
                  <td className="tiny">{formatDateTime(a.since)}</td>
                  <td>{a.id === me.id ? <span className="tiny">You</span> : <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(a.id)}>Change</button>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>

          <form className="card admin-reason" onSubmit={(e) => { e.preventDefault(); if (email.trim()) add.mutate(); }}>
            <h2 className="admin-section-title">Add an admin</h2>
            <p className="tiny">They need their own CPSE account (signed up in the customer app), not a shop account.</p>
            <div className="rewards-adjust">
              <div className="input-wrapper"><label className="input-label" htmlFor="tm-email">Email</label>
                <input id="tm-email" type="email" className="input-field" value={email} onChange={(e) => setEmail(e.target.value)} /></div>
              <div className="input-wrapper"><label className="input-label" htmlFor="tm-role">Role</label>
                <select id="tm-role" className="input-field" value={role} onChange={(e) => setRole(e.target.value)}>
                  {t.roles.map((r) => <option key={r.role} value={r.role}>{r.label}</option>)}
                </select></div>
            </div>
            <div><button type="submit" className="btn btn-primary btn-sm" disabled={add.isPending || !email.trim()}>{add.isPending ? 'Adding…' : 'Add admin'}</button></div>
          </form>

          <section>
            <h2 className="admin-section-title">What each role can do</h2>
            <dl className="kv">
              {t.roles.map((r) => (
                <div key={r.role} style={{ display: 'contents' }}><dt>{r.label}</dt><dd className="tiny">{r.permissions.join(', ')}</dd></div>
              ))}
            </dl>
          </section>
        </div>
      )}
      {editingRow && t && <TeamMemberModal member={editingRow} roles={t.roles} onClose={() => setEditing(null)} onSaved={(data, message) => { done(message)(data); setEditing(null); }} />}
    </div>
  );
}

function TeamMemberModal({ member, roles, onClose, onSaved }: {
  member: { id: string; email: string; role: string; roleLabel: string };
  roles: { role: string; label: string }[];
  onClose: () => void;
  onSaved: (data: Awaited<ReturnType<typeof adminApi.team>>, message: string) => void;
}) {
  const { showToast } = useToast();
  const [role, setRole] = useState(member.role);
  const change = useMutation({
    mutationFn: (reason: string) => adminApi.changeAdminRole(member.id, role, reason),
    onSuccess: (data) => onSaved(data, `${member.email} is now ${roles.find((r) => r.role === role)?.label ?? role}.`),
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  const remove = useMutation({
    mutationFn: (reason: string) => adminApi.removeAdmin(member.id, reason),
    onSuccess: (data) => onSaved(data, `${member.email} is no longer an admin.`),
    onError: (err) => showToast(errorMessage(err), 'error'),
  });
  return (
    <Modal title={member.email} onClose={onClose} busy={change.isPending || remove.isPending}>
      <div className="stack">
        <div className="input-wrapper"><label className="input-label" htmlFor="tm-new-role">Role</label>
          <select id="tm-new-role" className="input-field" value={role} onChange={(e) => setRole(e.target.value)}>
            {roles.map((r) => <option key={r.role} value={r.role}>{r.label}</option>)}
          </select></div>
        {role !== member.role && (
          <ReasonForm id="tm-change" label={`Change ${member.roleLabel} → ${roles.find((r) => r.role === role)?.label} — why?`} submitLabel="Change role" danger={false}
            busy={change.isPending} onSubmit={(reason) => change.mutate(reason)} />
        )}
        <ReasonForm id="tm-remove" label="Remove as admin — they can no longer use this portal. Why?" submitLabel="Remove admin" busy={remove.isPending} onSubmit={(reason) => remove.mutate(reason)} />
      </div>
    </Modal>
  );
}
