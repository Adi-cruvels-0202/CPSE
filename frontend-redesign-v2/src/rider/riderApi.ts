import { API_BASE, ApiError, type Meta } from '@/merchant/api/client';

/**
 * The CPSE rider app's client (backend /rider). A rider keeps their own
 * session under their own key, like the admin console, so it never signs a
 * shopper or a shop owner out in the same browser.
 */

const KEY = 'cpse.rider.session';

export interface RiderSession { accessToken: string; refreshToken: string }
export interface Rider {
  id: string; fullName: string; phone: string; vehicleType: string; vehicleNumber: string | null;
  emergencyContactName: string | null; emergencyContactPhone: string | null;
  status: 'applied' | 'approved' | 'rejected' | 'suspended'; statusLabel: string; statusReason: string | null;
  isOnline: boolean; lastSeenAt: string | null;
  documents: { id: string; type: string; label: string; uploadedAt: string }[]; missingDocuments: string[];
}
export interface Place { name: string | null; phone: string | null; address: string | null; mapsUrl: string | null }
export interface RiderOffer {
  id: string; expiresAt: string; toPickupKm: number | null; tripKm: number | null; etaMinutes: number; payPaise: number;
  /** Peak bonus if finished while its window is open (migration 0059). */
  bonusPaise?: number;
  pickup: Place; dropArea: string | null; collectCashPaise: number | null;
}
export interface RiderDelivery {
  id: string; status: string; statusLabel: string; orderNumber: string | null; distanceKm: number | null;
  pickup: Place; drop: Place & { area?: string | null }; collectCashPaise: number | null; payPaise: number;
  createdAt: string; pickedUpAt: string | null; deliveredAt: string | null; failureReason: string | null;
  /** Proof-of-delivery photo (migration 0058). */
  proofPhoto: { takenAt: string } | null; proofPhotoRequired: boolean;
}
export interface RiderEarnings {
  summary: { unpaidPaise: number; paidPaise: number; todayPaise: number; deliveries: number };
  earnings: { id: string; deliveryId: string | null; kind: string; amountPaise: number; distanceKm: number | null; note?: string | null; paid: boolean; at: string }[];
  payouts: { id: string; amountPaise: number; earningsCount: number; reference: string; note: string | null; at: string }[];
}

/** One Monday-to-Sunday week of pay (migration 0068), India time. */
export interface RiderWeek {
  start: string;
  endsOn: string;
  isOver: boolean;
  trips: number;
  totalPaise: number;
  unpaidPaise: number;
}

/** Today's bonuses (migration 0059), India time. */
export interface RiderBonus {
  id: string; name: string; kind: 'peak' | 'daily_target'; amountPaise: number; startTime: string | null; endTime: string | null;
  targetDeliveries: number | null; zone: { id: string; name: string | null } | null;
  state: 'later' | 'now' | 'over' | 'open' | 'earned'; progress?: number; earnedPaise: number;
}

export const DOC_LABELS: Record<string, string> = {
  id_proof: 'ID proof (Aadhaar / PAN / voter ID)', driving_licence: 'Driving licence', vehicle_rc: 'Vehicle RC', photo: 'Your photo',
};
export const VEHICLES = [['scooter', 'Scooter'], ['motorbike', 'Motorbike'], ['bicycle', 'Bicycle'], ['car', 'Car']] as const;

export function readRiderSession(): RiderSession | null {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(KEY) ?? 'null');
    return parsed?.accessToken && parsed?.refreshToken ? parsed : null;
  } catch {
    return null;
  }
}

export function writeRiderSession(session: RiderSession | null) {
  try {
    if (session) window.localStorage.setItem(KEY, JSON.stringify({ accessToken: session.accessToken, refreshToken: session.refreshToken }));
    else window.localStorage.removeItem(KEY);
  } catch {
    // Storage blocked: the rider signs in again next time.
  }
}

type Req = { method: 'GET' | 'POST' | 'PATCH'; url: string; params?: Record<string, unknown>; body?: unknown; form?: FormData };

function query(params?: Record<string, unknown>) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) if (value !== undefined && value !== null && value !== '') qs.set(key, String(value));
  const s = qs.toString();
  return s ? `?${s}` : '';
}

async function raw(req: Req) {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const session = readRiderSession();
  if (session) headers.Authorization = `Bearer ${session.accessToken}`;
  if (req.body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    return await fetch(`${API_BASE}${req.url}${query(req.params)}`, {
      method: req.method,
      headers,
      body: req.form ?? (req.body === undefined ? undefined : JSON.stringify(req.body)),
    });
  } catch {
    throw new ApiError({ status: 0, code: 'NETWORK_ERROR', message: 'No connection. Check your internet and try again.' });
  }
}

async function toError(res: Response) {
  const body = await res.json().catch(() => null);
  return new ApiError({
    status: res.status, code: body?.error?.code ?? 'UNKNOWN', message: body?.error?.message ?? 'Something went wrong. Please try again.',
    details: body?.error?.details, requestId: body?.requestId ?? null,
  });
}

async function refresh(): Promise<boolean> {
  const session = readRiderSession();
  if (!session) return false;
  const res = await fetch(`${API_BASE}/auth/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: session.refreshToken }) }).catch(() => null);
  if (!res?.ok) {
    writeRiderSession(null);
    return false;
  }
  writeRiderSession((await res.json()).data.session);
  return true;
}

async function send<T>(req: Req, retried = false): Promise<{ data: T; meta?: Meta }> {
  const res = await raw(req);
  if (res.status === 401 && !retried && readRiderSession() && !req.url.includes('/auth/') && (await refresh())) return send<T>(req, true);
  if (!res.ok) throw await toError(res);
  const body = await res.json();
  return { data: body.data, meta: body.meta };
}

const get = async <T>(url: string, params?: Record<string, unknown>) => (await send<T>({ method: 'GET', url, params })).data;
const post = async <T>(url: string, body: unknown = {}) => (await send<T>({ method: 'POST', url, body })).data;

export const riderApi = {
  login: (email: string, password: string) => post<{ rider: Rider; session: RiderSession }>('/rider/auth/login', { email, password }),
  register: (body: { email: string; password: string; fullName: string; phone: string; vehicleType: string; vehicleNumber?: string }) =>
    post<{ rider: Rider; session: RiderSession | null; emailConfirmationRequired: boolean }>('/rider/auth/register', body),
  logout: () => post('/auth/logout'),
  me: () => get<{ rider: Rider }>('/rider/me'),
  updateMe: (body: Partial<Pick<Rider, 'fullName' | 'phone' | 'vehicleType' | 'vehicleNumber' | 'emergencyContactName' | 'emergencyContactPhone'>>) =>
    send<{ rider: Rider }>({ method: 'PATCH', url: '/rider/me', body }).then((r) => r.data),
  uploadDocument: (docType: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return send<{ rider: Rider }>({ method: 'POST', url: `/rider/me/documents/${docType}`, form }).then((r) => r.data);
  },
  availability: (body: { online: boolean; lat?: number; lng?: number }) => post<{ rider: Rider }>('/rider/availability', body),
  offers: () => get<{ offers: RiderOffer[] }>('/rider/offers'),
  accept: (offerId: string) => post<{ delivery: RiderDelivery }>(`/rider/offers/${offerId}/accept`),
  decline: (offerId: string) => post<{ declined: boolean }>(`/rider/offers/${offerId}/reject`),
  deliveries: (scope: 'active' | 'history', page = 1) => send<{ deliveries: RiderDelivery[] }>({ method: 'GET', url: '/rider/deliveries', params: { scope, page } }),
  pickedUp: (id: string, otp: string) => post<{ delivery: RiderDelivery }>(`/rider/deliveries/${id}/picked-up`, { otp }),
  proofPhoto: (id: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return send<{ delivery: RiderDelivery }>({ method: 'POST', url: `/rider/deliveries/${id}/proof-photo`, form }).then((r) => r.data);
  },
  delivered: (id: string, otp: string) => post<{ delivery: RiderDelivery }>(`/rider/deliveries/${id}/delivered`, { otp }),
  cannotDeliver: (id: string, reason: string) => post<{ released: boolean; status: string | null }>(`/rider/deliveries/${id}/cannot-deliver`, { reason }),
  earnings: (page = 1) => send<RiderEarnings>({ method: 'GET', url: '/rider/earnings', params: { page } }),
  statements: () => get<{ weeks: RiderWeek[]; ready: boolean }>("/rider/statements"),
  incentives: () => get<{ date: string; bonuses: RiderBonus[] }>('/rider/incentives'),
};
