/**
 * A friend's referral code from a shared link (/register?ref=CODE), kept until
 * the new customer is signed in — which may be after confirming their email —
 * and then applied once (see PendingReferral in AppShell).
 */
const KEY = 'cpse.pendingReferral';

export function savePendingReferral(code: string | null | undefined) {
  const clean = String(code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,12}$/.test(clean)) return;
  try { window.localStorage.setItem(KEY, clean); } catch { /* storage blocked: they can enter it on the Refer page */ }
}

export function readPendingReferral() {
  try { return window.localStorage.getItem(KEY); } catch { return null; }
}

export function clearPendingReferral() {
  try { window.localStorage.removeItem(KEY); } catch { /* nothing to clear */ }
}
