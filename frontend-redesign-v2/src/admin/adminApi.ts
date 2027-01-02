import { API_BASE, ApiError, type Meta } from "@/merchant/api/client";
import type {
  Conversation,
  PayableLine,
  PayoutAccount,
  PayoutBalance,
  PayoutStatus,
  ShopPayout,
  Verification,
} from "@/merchant/api/ops";

/**
 * The platform admin console (backend /admin). An admin is not a shop
 * account, so the console keeps its own session under its own key: signing
 * in here never signs a merchant out of the shop app in the same browser, or
 * the other way round. Same key as the original console, so one sign-in
 * covers both.
 */

const KEY = "cpse.admin.session";

/** Shop payouts (migration 0070). */
export interface PayoutSettings {
  isEnabled: boolean;
  startsAt: string | null;
  commissionBps: number;
  commissionTaxBps: number;
  holdDays: number;
  minPayoutPaise: number;
}
export interface PayoutOverview {
  ready: true;
  testMode: boolean;
  provider: string;
  settings: PayoutSettings;
  totals: {
    owedPaise: number;
    overpaidPaise: number;
    onTheWayPaise: number;
    paid30DaysPaise: number;
    commission30DaysPaise: number;
    commissionTax30DaysPaise: number;
    accountsWaiting: number;
    needsAttention: number;
    heldOrders: number;
  };
}
export interface PayoutHold {
  order: { id: string; orderNumber: string | null; totalPaise: number | null };
  store: { id: string; name: string | null };
  why: string;
  tries: number;
  since: string;
}
export interface PayoutShopRow {
  store: { id: string; name: string; city: string | null };
  owedPaise: number;
  availablePaise: number;
  onTheWayPaise: number;
  account: string | null;
  accountWaiting: boolean;
  isPaused: boolean;
  commissionBps: number | null;
  lastPayout: { status: PayoutStatus; statusLabel: string; at: string } | null;
  needsAttention: boolean;
}
export interface AdminPayoutShop {
  store: { id: string; name: string; city: string | null };
  testMode: boolean;
  balance: PayoutBalance;
  account: PayoutAccount | null;
  pendingAccount: PayoutAccount | null;
  verifiedNames: { legalName: string | null; ownerName: string | null };
  terms: {
    commissionBps: number | null;
    platformCommissionBps: number;
    isPaused: boolean;
    pauseReason: string | null;
  };
  payNowPaise: number;
  payouts: (ShopPayout & {
    source: "system" | "admin";
    partnerReference: string | null;
    reviewNote: string | null;
  })[];
  lines: PayableLine[];
}

export interface AdminSession { accessToken: string; refreshToken: string }

export function readAdminSession(): AdminSession | null {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(KEY) ?? "null");
    return parsed?.accessToken && parsed?.refreshToken ? parsed : null;
  } catch {
    return null;
  }
}

export function writeAdminSession(session: AdminSession | null) {
  try {
    if (session) window.localStorage.setItem(KEY, JSON.stringify({ accessToken: session.accessToken, refreshToken: session.refreshToken }));
    else window.localStorage.removeItem(KEY);
  } catch {
    // Storage blocked: the admin signs in again next time.
  }
}

type Req = { method: "get" | "post" | "put" | "patch" | "delete"; url: string; params?: Record<string, unknown>; body?: unknown };

function query(params?: Record<string, unknown>) {
  if (!params) return "";
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    qs.set(key, String(value));
  }
  const s = qs.toString();
  return s ? `?${s}` : "";
}

async function raw(req: Req) {
  const headers: Record<string, string> = { Accept: "application/json" };
  const session = readAdminSession();
  if (session) headers.Authorization = `Bearer ${session.accessToken}`;
  if (req.body !== undefined) headers["Content-Type"] = "application/json";
  try {
    return await fetch(`${API_BASE}${req.url}${query(req.params)}`, {
      method: req.method.toUpperCase(),
      headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
    });
  } catch {
    throw new ApiError({ status: 0, code: "NETWORK_ERROR", message: "Could not reach the server. Check your connection and try again." });
  }
}

async function toError(res: Response) {
  const body = await res.json().catch(() => null);
  return new ApiError({
    status: res.status,
    code: body?.error?.code ?? "UNKNOWN",
    message: body?.error?.message ?? "The server could not complete that request.",
    details: body?.error?.details,
    requestId: body?.requestId ?? null,
  });
}

async function refresh(): Promise<boolean> {
  const session = readAdminSession();
  if (!session) return false;
  const res = await fetch(`${API_BASE}/auth/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ refreshToken: session.refreshToken }),
  }).catch(() => null);
  if (!res?.ok) {
    writeAdminSession(null);
    return false;
  }
  const json = await res.json().catch(() => null);
  if (!json?.data?.session) {
    writeAdminSession(null);
    return false;
  }
  writeAdminSession(json.data.session);
  return true;
}

async function send<T>(req: Req, retried = false): Promise<{ data: T; meta?: Meta }> {
  const res = await raw(req);
  if (!res.ok) {
    if (res.status === 401 && readAdminSession() && !retried && !req.url.includes("/auth/")) {
      if (await refresh()) return send<T>(req, true);
    }
    throw await toError(res);
  }
  const json = await res.json().catch(() => ({}));
  return { data: json.data, meta: json.meta };
}

const get = async <T>(url: string, params?: Record<string, unknown>) => (await send<T>({ method: "get", url, params })).data;

/** A file download (CSV): same session and refresh as JSON calls. */
async function download(url: string, params: Record<string, unknown>, retried = false): Promise<{ blob: Blob; filename: string | null; truncated: boolean }> {
  const res = await raw({ method: "get", url, params });
  if (!res.ok) {
    if (res.status === 401 && readAdminSession() && !retried && (await refresh())) return download(url, params, true);
    throw await toError(res);
  }
  const disposition = res.headers.get("Content-Disposition") ?? "";
  return { blob: await res.blob(), filename: /filename="([^"]+)"/.exec(disposition)?.[1] ?? null, truncated: res.headers.get("X-Report-Truncated") === "true" };
}
const post = async <T>(url: string, body: unknown = {}) => (await send<T>({ method: "post", url, body })).data;
const put = async <T>(url: string, body: unknown = {}) => (await send<T>({ method: "put", url, body })).data;
const patch = async <T>(url: string, body: unknown = {}) => (await send<T>({ method: "patch", url, body })).data;
const del = async <T>(url: string, body: unknown = {}) => (await send<T>({ method: "delete", url, body })).data;

export interface AdminMe { id: string; email: string; fullName: string | null; role?: string; roleLabel?: string; permissions?: string[] }
export interface TeamMember { id: string; email: string; fullName: string | null; role: string; roleLabel: string; permissions: string[]; since: string }
export interface TeamRole { role: string; label: string; permissions: string[] }
export interface Team { admins: TeamMember[]; roles: TeamRole[] }

export interface AdminAction {
  id: string; at: string; admin: { id: string | null; email: string }; action: string;
  target: { type: "store" | "account" | "admin"; id: string | null; label: string | null }; reason: string | null; details: Record<string, unknown>;
}
export interface Overview {
  you: { id: string; email: string };
  stores: { total: number; published: number; waitingForReview: number; sentBack: number; waitingToPublish: number };
  accounts: { total: number; merchants: number; customers: number; suspended: number };
  support: { escalated: number };
  recentActions: AdminAction[];
}
export interface StoreOwner { id: string; email: string; name: string | null; phone: string | null; isSuspended: boolean }
export interface AdminStoreRow {
  id: string; name: string; slug: string; city: string | null; shopCategory: string | null; isPublished: boolean;
  verificationStatus: "not_submitted" | "pending" | "verified" | "rejected"; verificationLabel: string; publishRequestedAt: string | null;
  createdAt: string; owner: StoreOwner | null;
}
export interface AdminStoreDetail {
  store: AdminStoreRow & { phone: string | null; email: string | null; address: string; missingForPublish: string[] };
  counts: { products: number; orders: number; ordersLast30Days: number };
  actions: AdminAction[];
}
export interface AdminAccount {
  id: string; email: string; name: string | null; phone: string | null; createdAt: string; type: "customer" | "merchant" | "admin";
  isSuspended: boolean; suspendedAt: string | null; suspendedReason: string | null; storeCount: number; orderCount: number;
}
export interface AdminAccountDetail { account: AdminAccount; stores: AdminStoreRow[]; actions: AdminAction[] }

export interface ReviewRow {
  storeId: string; name: string; slug: string; city: string | null; legalName: string | null;
  status: Verification["status"]; statusLabel: string; isPublished: boolean; submittedAt: string | null;
}
export interface ReviewView {
  store: { id: string; name: string; slug: string; phone: string | null; email: string | null; address: string; isPublished: boolean; publishRequestedAt: string | null };
  verification: Verification;
  published?: boolean;
}

// ── Platform rewards (CPSE coins) ───────────────────────────────────────────
import type { CoinCampaign } from "@/merchant/components/rewards/CoinCampaigns";
import type { CouponCampaign } from "@/merchant/components/rewards/CouponCampaigns";
export type { CoinCampaign, CouponCampaign };
export interface RewardSettings {
  isActive: boolean; earnCoinsPer100: number; coinValuePaise: number; minOrderPaiseToEarn: number; maxCoinsPerOrder: number | null;
  firstOrderBonus: number; milestoneOrders: number | null; milestoneBonus: number; pendingDays: number; expiryDays: number | null;
  excludedShopCategories: string[]; updatedAt: string;
  redemptionEnabled: boolean; minRedeemCoins: number; maxRedeemPercent: number; maxRedeemCoinsPerOrder: number | null;
  maxRedeemPaisePerOrder: number | null; minOrderPaiseToRedeem: number; coinsStackWithCoupons: boolean;
  vouchersEnabled: boolean; maxVouchersPerDay: number | null;
  referralEnabled: boolean; referrerBonus: number; refereeBonus: number; referralMinOrderPaise: number; maxReferralsPerCustomer: number | null;
}
/** Coin rules for one city (migration 0063); null = the platform setting. */
export interface CityRuleFields {
  earningEnabled: boolean | null; earnCoinsPer100: number | null; minOrderPaiseToEarn: number | null; maxCoinsPerOrder: number | null;
  redemptionEnabled: boolean | null; maxRedeemPercent: number | null; minOrderPaiseToRedeem: number | null;
  maxRedeemCoinsPerOrder: number | null; maxRedeemPaisePerOrder: number | null;
}
export interface CityRule extends CityRuleFields { city: string; shops: number; updatedAt: string }
export interface PlatformCoupon {
  id: string; code: string; title: string; description: string | null; discountType: 'percent' | 'flat' | 'free_delivery';
  percentOff: number | null; amountOffPaise: number | null; maxDiscountPaise: number | null; minOrderPaise: number;
  startsAt: string; endsAt: string | null; maxUses: number | null; maxUsesPerCustomer: number; audience: 'all' | 'new' | 'returning';
  shopCategories: string[] | null; stackableWithCoins: boolean; isActive: boolean; uses: number; discountGivenPaise: number; createdAt: string;
}
export interface AdminReferral {
  id: string; code: string; status: 'pending' | 'rewarded' | 'rejected';
  referrer: { id: string; name?: string | null; email?: string | null; phone?: string | null }; referee: { id: string; name?: string | null; email?: string | null; phone?: string | null };
  referrerCoins: number; refereeCoins: number; rejectedReason: string | null; createdAt: string; rewardedAt: string | null;
}
export interface VoucherBrand {
  id: string; provider: string; providerBrandId: string; name: string; category: string | null; description: string | null;
  terms: string | null; logoUrl: string | null; denominationsPaise: number[]; isActive: boolean; sortOrder: number;
}
export interface VoucherOrder {
  id: string; customer: { id: string; email?: string | null; name?: string | null }; brand: { id: string; name: string }; provider: string;
  valuePaise: number; coins: number; status: 'issuing' | 'issued' | 'failed'; providerOrderRef: string | null; hasCode: boolean;
  failureReason: string | null; attempts: number; lastAttemptAt: string | null; createdAt: string; issuedAt: string | null; failedAt: string | null;
}
// ── Delivery network (migration 0054) ──────────────────────────────────────
export interface DeliverySettings {
  isActive: boolean; selection: 'own_fleet_first' | 'cheapest' | 'fastest'; offerTimeoutSeconds: number; maxOfferAttempts: number;
  searchRadiusKm: number; avgSpeedKmph: number; riderBasePaise: number; riderPerKmPaise: number; riderCancelPaise: number;
  /** A CPSE rider must photograph the parcel at the door (migration 0058). */
  proofPhotoRequired: boolean;
  /** Deliveries a CPSE rider may carry at once, 1–5 (migration 0059). */
  maxActiveDeliveries?: number;
  updatedAt: string;
}
/** A rider bonus rule (migration 0059). Times are India time; days 0 = Sunday. */
export interface RiderIncentive {
  id: string; name: string; kind: 'peak' | 'daily_target'; amountPaise: number; daysOfWeek: number[];
  startTime: string | null; endTime: string | null; targetDeliveries: number | null;
  zone: { id: string; name: string | null } | null; startsOn: string; endsOn: string | null; isActive: boolean; updatedAt: string;
}
/** Delivery reports (spec §1.8). Money in paise, each kind in its own field. */
export interface ReportFigures {
  total: number; delivered: number; failed: number; cancelled: number; open: number; successRate: number | null;
  avgMinutesToDoor: number | null; avgMinutesPickupToDoor: number | null;
  // Present only with the delivery.reports permission (includesMoney).
  customerFeePaise?: number; partnerCostPaise?: number; partnerCostAtRiskPaise?: number; riderPayPaise?: number; riderAdjustmentsPaise?: number | null;
}
export interface DeliveryReport {
  range: { from: string; to: string }; filters: { provider: string | null; zoneId: string | null }; truncated: boolean; includesMoney: boolean;
  totals: ReportFigures;
  byProvider: (ReportFigures & { provider: string | null; label: string })[];
  byZone: (ReportFigures & { zoneId: string | null; name: string })[];
  byDay: (ReportFigures & { date: string })[];
  failures: {
    reasons: { status: string; reason: string; count: number }[];
    stoppedBy: { source: string; label: string; failed: number; cancelled: number }[];
    latest: { id: string; status: string; at: string; storeName: string | null; orderNumber: string | null; provider: string | null; providerLabel: string | null; reason: string; stoppedBy: string | null }[];
  };
}
export type ReportQuery = { from: string; to: string; provider?: string; zoneId?: string };

/** Admin → Finance (spec §4.3). Money in paise, each kind in its own field; read-only. */
type Tally = { count: number; amountPaise: number };
type VoucherTally = { count: number; faceValuePaise: number; coinValuePaise: number };
type CoinTally = { grants: number; coins: number; coinsTakenBack: number; valuePaise: number };
export interface FinanceShopRow {
  storeId: string; storeName: string; orders: number; coinDiscountPaise: number; cpseCoinPaise: number; shopCoinPaise: number;
  cpseCouponPaise: number; shopCampaignPaise: number; netDiscountFundingPaise: number;
}
export interface FinanceReport {
  range: { from: string; to: string };
  truncated: boolean;
  discounts: {
    coins: { orders: number; coins: number; discountPaise: number; cpsePaise: number; shopPaise: number; reversedOrders: number };
    cpseCoupons: { uses: number; discountPaise: number; shopDeliveryWaivedPaise: number; cpseDeliveryWaivedPaise: number };
    campaignCoins: { cpse: CoinTally; shops: CoinTally };
    cpseFundedPaise: number;
    shopFundedPaise: number;
  };
  shops: FinanceShopRow[];
  vouchers: { issued: VoucherTally; issuing: VoucherTally; failed: VoucherTally; providerCostKnown: boolean };
  riders: {
    earnedPaise: number; byKind: Record<string, number>; paidOutPaise: number; payouts: number; unpaidNowPaise: number; ridersOwed: number;
    ridersBelowZero: Tally;
  };
  delivery: { customerFeePaise: number; partnerCostPaise: number; partnerCostAtRiskPaise: number; riderPayPaise: number; riderAdjustmentsPaise: number; marginPaise: number };
  payments: {
    online: Tally & { byProvider: Record<string, Tally> };
    cash: Tally;
    khata: Tally;
    refunded: Tally & { byMethod: Record<string, number> };
    refundsFailed: Tally;
    refundsOpenNow: Tally;
  };
}
export type FinanceQuery = { from: string; to: string };
export interface DeliveryProvider { code: string; name: string; isEnabled: boolean; priority: number; maxCostPaise: number | null; maxEtaMinutes: number | null }
export interface DeliveryZone { id: string; name: string; city: string | null; centreLat: number; centreLng: number; radiusKm: number; isActive: boolean }
export interface AdminDelivery {
  id: string; orderId: string; storeId: string; status: string; statusLabel: string; provider: string | null; providerLabel: string | null;
  distanceKm: number | null; failureReason: string | null; cancelReason: string | null; bookingRef: string | null;
  rider: { id: string | null; name: string | null; phone: string | null; vehicleType: string | null; vehicleNumber: string | null } | null;
  providerCostPaise: number | null; timeline: { status: string; label: string; source: string; note: string | null; at: string }[];
  createdAt: string; assignedAt: string | null; pickedUpAt: string | null; deliveredAt: string | null; storeName?: string | null; orderNumber?: string | null;
  proofPhoto?: { takenAt: string } | null;
}
export interface AdminDeliveryDetail {
  delivery: AdminDelivery;
  quotes: { provider: string; providerLabel: string; serviceable: boolean; pricePaise: number | null; etaMinutes: number | null; reason: string | null; chosen: boolean; at: string }[];
  offers: { id: string; rider: { id: string; name: string | null }; status: string; distanceKm: number | null; offeredAt: string; respondedAt: string | null; by: string }[];
}
export interface DeliverySummary {
  lastSevenDays: { total: number; byStatus: Record<string, number>; byProvider: Record<string, { total: number; delivered: number; failed: number; cancelled: number }> };
  open: number; riders: { applied: number; approved: number; online: number };
}
export interface AdminRider {
  id: string; fullName: string; phone: string; vehicleType: string; vehicleNumber: string | null; emergencyContactName: string | null; emergencyContactPhone: string | null;
  status: 'applied' | 'approved' | 'rejected' | 'suspended'; statusLabel: string; statusReason: string | null; isOnline: boolean; lastSeenAt: string | null;
  missingDocuments: string[]; createdAt: string; onDelivery?: boolean; email?: string | null;
}
export interface AdminRiderDetail {
  rider: AdminRider;
  documents: { id: string; type: string; label: string; mimeType: string; uploadedAt: string }[];
  earnings: { summary: { unpaidPaise: number; paidPaise: number; todayPaise: number; deliveries: number }; payouts: { id: string; amountPaise: number; earningsCount: number; reference: string; note: string | null; at: string }[] };
}
export interface VoucherSummary { issued: number; issuing: number; failed: number; coinsSpent: number; valueIssuedPaise: number }
export interface RewardWallet {
  available: number; pending: number; reserved: number; lifetimeEarned: number; lifetimeRedeemed: number; lifetimeExpired: number;
  availableValuePaise: number; redemptionSuspended: boolean; redemptionSuspendedReason: string | null;
}
export interface RewardEntry {
  id: string; kind: string; label: string; coins: number; change: number; pending: boolean; availableAfter: number; pendingAfter: number;
  reason: string; order: { id: string; orderNumber: string | null } | null; store: { id: string; name: string | null } | null;
  availableAt: string | null; expiresAt: string | null; byAdmin: boolean; at: string;
}
export interface RewardPerson { id: string; email: string | null; name: string | null; phone: string | null }
export interface RewardSummary {
  isActive: boolean; coinValuePaise: number; issued: number; adjustedIn: number; adjustedOut: number; reversed: number; expired: number;
  redeemed: number; outstanding: number; liabilityPaise: number; wallets: number;
}

export interface GoogleSettings { isEnabled: boolean }
export type GoogleConnectionStatus = 'in_progress' | 'pending_verification' | 'verified' | 'disconnected';
export interface AdminGoogleConnection {
  store: { id: string; name: string | null; slug: string | null; city: string | null; isPublished: boolean };
  status: GoogleConnectionStatus; path: 'new_listing' | 'existing_listing' | null; mapsUrl: string | null;
  storefrontLinked: boolean; storefrontLinkOutdated: boolean; statusChangedAt: string | null; updatedAt: string | null; stalled: boolean;
}
export type GoogleCounts = Record<GoogleConnectionStatus | 'stalled', number>;

/** Something that keeps failing (migration 0065). */
export interface SystemAlert {
  id: string;
  kind: "job" | "delivery_partner" | "voucher_provider";
  subject: string;
  operation: string | null;
  title: string;
  failures: number;
  lastError: string | null;
  firstFailedAt: string;
  lastFailedAt: string;
  openedAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  resolution: "recovered" | "closed" | null;
}

export interface StatementWeek {
  start: string;
  endsOn: string;
  isOver: boolean;
}
export interface RiderStatement {
  rider: { id: string; name: string; phone: string };
  trips: number;
  tripsPaise: number;
  bonusPaise: number;
  otherPaise: number;
  totalPaise: number;
  carriedPaise: number;
  duePaise: number;
}
export interface RiderStatementDetail {
  week: StatementWeek;
  statement: RiderStatement;
  /** Unpaid corrections made after the week ended; not part of `duePaise`. */
  laterCorrectionsPaise: number;
  lines: {
    id: string;
    deliveryId: string | null;
    kind: string;
    amountPaise: number;
    distanceKm: number | null;
    note: string | null;
    paid: boolean;
    at: string;
  }[];
  payouts: {
    id: string;
    amountPaise: number;
    reference: string;
    note: string | null;
    at: string;
  }[];
}

export const adminApi = {
  login: (email: string, password: string) =>
    post<{ admin: AdminMe; session: AdminSession }>("/admin/auth/login", { email, password }),
  me: () => get<{ admin: AdminMe }>("/admin/me"),
  overview: () => get<{ overview: Overview }>("/admin/overview"),
  stores: (params: { search?: string; verification?: string; published?: string; page?: number }) => send<{ stores: AdminStoreRow[] }>({ method: "get", url: "/admin/stores", params }),
  store: (storeId: string) => get<AdminStoreDetail>(`/admin/stores/${storeId}`),
  unpublishStore: (storeId: string, reason: string) => post<AdminStoreDetail>(`/admin/stores/${storeId}/unpublish`, { reason }),
  accounts: (params: { search?: string; kind?: string; status?: string; page?: number }) => send<{ accounts: AdminAccount[] }>({ method: "get", url: "/admin/accounts", params }),
  account: (accountId: string) => get<AdminAccountDetail>(`/admin/accounts/${accountId}`),
  suspend: (accountId: string, reason: string) => post<AdminAccountDetail>(`/admin/accounts/${accountId}/suspend`, { reason }),
  reinstate: (accountId: string, reason: string) => post<AdminAccountDetail>(`/admin/accounts/${accountId}/reinstate`, { reason }),
  log: (params: { targetType?: string; page?: number }) => send<{ actions: AdminAction[] }>({ method: "get", url: "/admin/log", params }),
  logout: () => post("/auth/logout"),
  queue: (params: { status?: string; page?: number }) => send<{ stores: ReviewRow[] }>({ method: "get", url: "/admin/verifications", params }),
  review: (storeId: string) => get<ReviewView>(`/admin/verifications/${storeId}`),
  documentUrl: (storeId: string, documentId: string) => get<{ url: string; expiresInSeconds: number }>(`/admin/verifications/${storeId}/documents/${documentId}/url`),
  approve: (storeId: string, note?: string) => post<ReviewView>(`/admin/verifications/${storeId}/approve`, note ? { note } : {}),
  reject: (storeId: string, reason: string, note?: string) => post<ReviewView>(`/admin/verifications/${storeId}/reject`, { reason, ...(note ? { note } : {}) }),
  escalated: () => get<{ conversations: (Conversation & { store?: { id: string; name: string } })[] }>("/admin/support"),
  conversation: (id: string) => get<{ conversation: Conversation & { store?: { id: string; name: string } } }>(`/admin/support/${id}`),
  reply: (id: string, body: string, resolve = false) => post<{ conversation: Conversation }>(`/admin/support/${id}/messages`, { body, resolve }),
  rewardSettings: () => get<{ settings: RewardSettings }>("/admin/rewards/settings"),
  saveRewardSettings: (body: Partial<Omit<RewardSettings, "updatedAt">>) => put<{ settings: RewardSettings }>("/admin/rewards/settings", body),
  cityRules: () => get<{ rules: CityRule[]; cities: { city: string; shops: number }[] }>("/admin/rewards/city-rules"),
  saveCityRule: (city: string, body: Partial<CityRuleFields>) =>
    put<{ rule: CityRule }>("/admin/rewards/city-rules", { city, ...body }),
  removeCityRule: (city: string) => del<{ removed: true }>(`/admin/rewards/city-rules?city=${encodeURIComponent(city)}`),
  coinCampaigns: () => get<{ campaigns: CoinCampaign[]; ready: boolean }>("/admin/rewards/campaigns"),
  createCoinCampaign: (body: Record<string, unknown>) => post<{ campaign: CoinCampaign }>("/admin/rewards/campaigns", body),
  updateCoinCampaign: (id: string, body: Record<string, unknown>) => patch<{ campaign: CoinCampaign }>(`/admin/rewards/campaigns/${id}`, body),
  rewardSummary: () => get<{ summary: RewardSummary }>("/admin/rewards/summary"),
  rewardAnalytics: (from: string, to: string) =>
    get<RewardAnalytics>(`/admin/rewards/analytics?from=${from}&to=${to}`),
  rewardWallets: (params: { search?: string; page?: number }) => send<{ wallets: { customer: RewardPerson; wallet: RewardWallet }[] }>({ method: "get", url: "/admin/rewards/wallets", params }),
  rewardWallet: (customerId: string, page = 1) => send<{ customer: RewardPerson; wallet: RewardWallet; entries: RewardEntry[] }>({ method: "get", url: `/admin/rewards/wallets/${customerId}`, params: { page } }),
  adjustCoins: (customerId: string, body: { coins: number; reason: string; idempotencyKey: string }) =>
    post<{ customer: RewardPerson; wallet: RewardWallet; entries: RewardEntry[] }>(`/admin/rewards/wallets/${customerId}/adjust`, body),
  suspendRedemption: (customerId: string, reason: string) => post(`/admin/rewards/wallets/${customerId}/suspend`, { reason }),
  reinstateRedemption: (customerId: string, reason: string) => post(`/admin/rewards/wallets/${customerId}/reinstate`, { reason }),
  voucherSummary: () => get<{ summary: VoucherSummary }>("/admin/vouchers/summary"),
  voucherBrands: () => get<{ brands: VoucherBrand[]; provider: string }>("/admin/vouchers/brands"),
  syncVoucherBrands: () => post<{ brands: VoucherBrand[]; provider: string; sync: { added: number; updated: number } }>("/admin/vouchers/brands/sync", {}),
  updateVoucherBrand: (brandId: string, body: { isActive?: boolean; sortOrder?: number; denominationsPaise?: number[] }) =>
    patch<{ brand: VoucherBrand }>(`/admin/vouchers/brands/${brandId}`, body),
  voucherOrders: (params: { status?: string; page?: number }) => send<{ orders: VoucherOrder[] }>({ method: "get", url: "/admin/vouchers/orders", params }),
  checkVoucherOrder: (orderId: string) => post<{ order: VoucherOrder; outcome: string }>(`/admin/vouchers/orders/${orderId}/check`, {}),
  couponCampaigns: () => get<{ campaigns: CouponCampaign[]; ready: boolean }>("/admin/coupons/campaigns"),
  createCouponCampaign: (body: Record<string, unknown>) => post<{ campaign: CouponCampaign }>("/admin/coupons/campaigns", body),
  updateCouponCampaign: (id: string, body: Record<string, unknown>) => patch<{ campaign: CouponCampaign }>(`/admin/coupons/campaigns/${id}`, body),
  platformCoupons: () => get<{ coupons: PlatformCoupon[] }>("/admin/coupons"),
  createPlatformCoupon: (body: Record<string, unknown>) => post<{ coupon: PlatformCoupon }>("/admin/coupons", body),
  updatePlatformCoupon: (couponId: string, body: Record<string, unknown>) => patch<{ coupon: PlatformCoupon }>(`/admin/coupons/${couponId}`, body),
  referrals: (params: { status?: string; page?: number }) => send<{ referrals: AdminReferral[] }>({ method: "get", url: "/admin/referrals", params }),
  rejectReferral: (referralId: string, reason: string) => post<{ rejected: boolean }>(`/admin/referrals/${referralId}/reject`, { reason }),
  deliverySettings: () => get<{ settings: DeliverySettings }>("/admin/delivery/settings"),
  saveDeliverySettings: (body: Partial<Omit<DeliverySettings, 'updatedAt'>>) => put<{ settings: DeliverySettings }>("/admin/delivery/settings", body),
  deliverySummary: () => get<{ summary: DeliverySummary }>("/admin/delivery/summary"),
  deliveryProviders: () => get<{ providers: DeliveryProvider[] }>("/admin/delivery/providers"),
  updateDeliveryProvider: (code: string, body: Partial<Omit<DeliveryProvider, 'code' | 'name'>>) => patch<{ provider: DeliveryProvider }>("/admin/delivery/providers", { code, ...body }),
  deliveryZones: () => get<{ zones: DeliveryZone[] }>("/admin/delivery/zones"),
  createDeliveryZone: (body: Omit<DeliveryZone, 'id'>) => post<{ zone: DeliveryZone }>("/admin/delivery/zones", body),
  deliveryReport: (q: ReportQuery) => get<{ report: DeliveryReport }>("/admin/delivery/reports", q),
  exportDeliveryReport: (q: ReportQuery) => download("/admin/delivery/reports/export", q),
  finance: (q: FinanceQuery) => get<{ finance: FinanceReport }>("/admin/finance/reconciliation", q),
  exportFinanceShops: (q: FinanceQuery) => download("/admin/finance/reconciliation/shops.csv", q),
  shopCampaignBalances: () =>
    get<{ ready: boolean; shops: ShopCampaignBalance[]; totals: { owedPaise: number; creditPaise: number; collectedPaise: number; waivedPaise: number } }>(
      "/admin/finance/shop-campaigns",
    ),
  exportShopCampaignBalances: () => download("/admin/finance/shop-campaigns.csv", {}),
  shopCampaignStatement: (storeId: string) => get<ShopCampaignStatement>(`/admin/finance/shop-campaigns/${storeId}`),
  settleShopCampaigns: (storeId: string, body: ShopCampaignSettlementInput) =>
    post<ShopCampaignStatement & { settlementId: string }>(`/admin/finance/shop-campaigns/${storeId}/settlements`, body),
  riderIncentives: () => get<{ rules: RiderIncentive[]; available: boolean }>("/admin/delivery/incentives"),
  createRiderIncentive: (body: Record<string, unknown>) => post<{ rule: RiderIncentive }>("/admin/delivery/incentives", body),
  updateRiderIncentive: (ruleId: string, body: Record<string, unknown>) => patch<{ rule: RiderIncentive }>(`/admin/delivery/incentives/${ruleId}`, body),
  updateDeliveryZone: (zoneId: string, body: Omit<DeliveryZone, 'id'>) => put<{ zone: DeliveryZone }>(`/admin/delivery/zones/${zoneId}`, body),
  deliveries: (params: { status?: string; page?: number }) => send<{ deliveries: AdminDelivery[] }>({ method: "get", url: "/admin/delivery/requests", params }),
  delivery: (requestId: string) => get<AdminDeliveryDetail>(`/admin/delivery/requests/${requestId}`),
  deliveryProofPhoto: (requestId: string) => get<{ url: string; expiresInSeconds: number }>(`/admin/delivery/requests/${requestId}/proof-photo`),
  assignDelivery: (requestId: string, riderId: string) => post<AdminDeliveryDetail>(`/admin/delivery/requests/${requestId}/assign`, { riderId }),
  cancelDelivery: (requestId: string, reason: string) => post<AdminDeliveryDetail>(`/admin/delivery/requests/${requestId}/cancel`, { reason }),
  riders: (params: { status?: string; search?: string; page?: number }) => send<{ riders: AdminRider[] }>({ method: "get", url: "/admin/riders", params }),
  rider: (riderId: string) => get<AdminRiderDetail>(`/admin/riders/${riderId}`),
  riderDocumentUrl: (riderId: string, documentId: string) => get<{ url: string; expiresInSeconds: number }>(`/admin/riders/${riderId}/documents/${documentId}/url`),
  decideRider: (riderId: string, decision: 'approve' | 'reject' | 'suspend' | 'reinstate', reason?: string) =>
    post<AdminRiderDetail>(`/admin/riders/${riderId}/${decision}`, reason ? { reason } : {}),
  payoutOverview: () => get<PayoutOverview | { ready: false }>("/admin/payouts/overview"),
  savePayoutSettings: (body: Omit<PayoutSettings, "startsAt">) =>
    put<PayoutOverview>("/admin/payouts/settings", body),
  payoutShops: (params: { filter: string; search?: string; page: number }) =>
    send<{ shops: PayoutShopRow[] }>({ method: "get", url: "/admin/payouts/shops", params }),
  payoutShop: (storeId: string) => get<AdminPayoutShop>(`/admin/payouts/shops/${storeId}`),
  savePayoutTerms: (
    storeId: string,
    body: { commissionBps: number | null; isPaused: boolean; reason: string },
  ) => put<AdminPayoutShop>(`/admin/payouts/shops/${storeId}/terms`, body),
  payShop: (storeId: string, amountPaise: number) =>
    post<AdminPayoutShop>(`/admin/payouts/shops/${storeId}/pay`, { amountPaise }),
  adjustPayable: (storeId: string, body: { amountPaise: number; note: string; key: string }) =>
    post<AdminPayoutShop>(`/admin/payouts/shops/${storeId}/adjustments`, body),
  approvePayoutAccount: (accountId: string) =>
    post<AdminPayoutShop>(`/admin/payouts/accounts/${accountId}/approve`, {}),
  rejectPayoutAccount: (accountId: string, reason: string) =>
    post<AdminPayoutShop>(`/admin/payouts/accounts/${accountId}/reject`, { reason }),
  reviewPayout: (payoutId: string, body: { wasPaid: boolean; note: string }) =>
    post<AdminPayoutShop>(`/admin/payouts/${payoutId}/reviewed`, body),
  payoutHolds: (page: number) =>
    send<{ holds: PayoutHold[] }>({ method: "get", url: "/admin/payouts/holds", params: { page } }),
  settlePayoutHold: (orderId: string, note: string) =>
    post<PayoutOverview>(`/admin/payouts/holds/${orderId}/settle`, { note }),
  /** Weekly rider pay (migration 0068). `week` is any date in the week; none = the last finished one. */
  riderStatements: (params: { week?: string; page?: number }) =>
    send<{
      week: StatementWeek;
      statements: RiderStatement[];
      totals: { totalPaise: number; duePaise: number };
      ready: boolean;
    }>({ method: "get", url: "/admin/riders/statements", params }),
  riderStatement: (riderId: string, week: string) =>
    get<RiderStatementDetail>(`/admin/riders/${riderId}/statement`, { week }),
  payRiderStatement: (
    riderId: string,
    body: { week: string; amountPaise: number; reference: string },
  ) => post<RiderStatementDetail>(`/admin/riders/${riderId}/statement/paid`, body),
  recordRiderPayout: (riderId: string, body: { reference: string; note?: string }) => post<AdminRiderDetail>(`/admin/riders/${riderId}/payouts`, body),
  /** A signed correction to a rider's pay (migration 0059); the same key twice changes nothing. */
  adjustRiderEarnings: (riderId: string, body: { amountPaise: number; note: string; key: string }) => post<AdminRiderDetail>(`/admin/riders/${riderId}/adjustments`, body),
  googleSettings: () => get<{ settings: GoogleSettings }>("/admin/google/settings"),
  saveGoogleSettings: (isEnabled: boolean) => put<{ settings: GoogleSettings }>("/admin/google/settings", { isEnabled }),
  googleConnections: (params: { status?: string; page?: number }) =>
    send<{ connections: AdminGoogleConnection[]; counts: GoogleCounts }>({ method: "get", url: "/admin/google/connections", params }),
  alertSummary: () =>
    get<{
      open: number;
      unseen: number;
      latest: { id: string; title: string } | null;
      ready: boolean;
    }>("/admin/alerts/summary"),
  alerts: (params: { state?: string; page?: number }) =>
    send<{ alerts: SystemAlert[]; ready: boolean }>({ method: "get", url: "/admin/alerts", params }),
  acknowledgeAlert: (alertId: string) =>
    post<{ alert: SystemAlert }>(`/admin/alerts/${alertId}/acknowledge`, {}),
  closeAlert: (alertId: string, reason: string) =>
    post<{ alert: SystemAlert }>(`/admin/alerts/${alertId}/close`, { reason }),
  team: () => get<Team>("/admin/admins"),
  addAdmin: (email: string, role: string) => post<Team>("/admin/admins", { email, role }),
  changeAdminRole: (adminId: string, role: string, reason: string) => patch<Team>(`/admin/admins/${adminId}`, { role, reason }),
  removeAdmin: (adminId: string, reason: string) => del<Team>(`/admin/admins/${adminId}`, { reason }),
};

/** What a shop owes for its own coin campaigns (migration 0064). Paise; owed below zero is a credit. */
export interface ShopCampaignBalance {
  storeId: string;
  storeName: string;
  chargedPaise: number;
  refundedPaise: number;
  collectedPaise: number;
  waivedPaise: number;
  creditPaidPaise: number;
  correctedCollectedPaise: number;
  correctedWaivedPaise: number;
  correctedCreditPaidPaise: number;
  /** Write-offs no longer needed once refunds took the balance below zero. */
  waiverReleasedPaise: number;
  waivedOpenPaise: number;
  owedPaise: number;
  grants: number;
  lastGrantAt: string | null;
  lastSettlementAt: string | null;
}
export interface ShopCampaignStatement {
  balance: ShopCampaignBalance;
  campaigns: {
    id: string;
    name: string;
    startsAt: string;
    endsAt: string;
    isActive: boolean;
    approved: boolean;
    coinsGiven: number;
    coinsTakenBack: number;
    chargedPaise: number;
    refundedPaise: number;
  }[];
  settlements: {
    id: string;
    kind: "collected" | "waived" | "credit_paid" | "correction";
    amountPaise: number;
    correctsId: string | null;
    /** A write-off: what still stands of it. */
    openPaise: number | null;
    owedBeforePaise: number;
    reference: string | null;
    note: string | null;
    recordedBy: string | null;
    at: string;
  }[];
}
export interface ShopCampaignSettlementInput {
  kind: "collected" | "waived" | "credit_paid" | "correction";
  correctsId?: string;
  amountPaise: number;
  reference?: string;
  note?: string;
  idempotencyKey: string;
}
/** `GET /admin/rewards/analytics` (migration 0067). Coins are counts; money is paise. */
export interface RewardAnalyticsPlace {
  key: string;
  earned: number;
  bonus: number;
  campaign: number;
  used: number;
  reversed: number;
  ordersEarning: number;
  ordersWithCoins: number;
  coinDiscountPaise: number;
  couponUses: number;
  couponDiscountPaise: number;
  couponWaivedDeliveryPaise: number;
}
export interface RewardAnalytics {
  from: string;
  to: string;
  coinValuePaise: number;
  totals: {
    earned: number;
    bonus: number;
    campaign: number;
    usedAtShops: number;
    returnedAtShops: number;
    usedForVouchers: number;
    returnedForVouchers: number;
    reversed: number;
    expired: number;
    adjustedIn: number;
    adjustedOut: number;
    ordersEarning: number;
    ordersWithCoins: number;
    coinDiscountPaise: number;
    coinDiscountPlatformPaise: number;
    coinDiscountMerchantPaise: number;
    voucherValuePaise: number;
    couponUses: number;
    couponUsesReversed: number;
    couponDiscountPaise: number;
    couponWaivedDeliveryPaise: number;
  };
  byCity: RewardAnalyticsPlace[];
  byShopType: RewardAnalyticsPlace[];
  byDay: { day: string; given: number; used: number; expired: number }[];
  coinCampaigns: {
    id: string;
    name: string;
    kind: "multiplier" | "bonus";
    fundedBy: "cpse" | "shop";
    storeName: string | null;
    startsAt: string;
    endsAt: string;
    isActive: boolean;
    approved: boolean;
    givenCoins: number;
    givenValuePaise: number;
    takenBackCoins: number;
    customers: number;
    orders: number;
    budgetCoins: number;
    spentCoins: number;
    leftCoins: number;
  }[];
  couponCampaigns: {
    id: string;
    name: string;
    fundedBy: "cpse" | "shop";
    storeName: string | null;
    startsAt: string;
    endsAt: string;
    isActive: boolean;
    uses: number;
    givenPaise: number;
    budgetPaise: number;
    spentPaise: number;
    leftPaise: number;
  }[];
  coupons: {
    id: string;
    code: string;
    title: string;
    fundedBy: "cpse" | "shop";
    storeName: string | null;
    uses: number;
    reversedUses: number;
    discountPaise: number;
    waivedDeliveryPaise: number;
  }[];
}
