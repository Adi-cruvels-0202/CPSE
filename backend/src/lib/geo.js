/**
 * Straight-line distances from stored coordinates (decision D5: no paid maps
 * service). Good enough to pick the nearest rider and estimate a fee; roads
 * make real trips longer, which the ETA's average speed absorbs.
 */
const EARTH_KM = 6371;
const rad = (deg) => (deg * Math.PI) / 180;

/** Kilometres between two points, or null when either is missing. */
export function distanceKm(lat1, lng1, lat2, lng2) {
  if ([lat1, lng1, lat2, lng2].some((v) => v === null || v === undefined || Number.isNaN(Number(v)))) return null;
  const dLat = rad(Number(lat2) - Number(lat1));
  const dLng = rad(Number(lng2) - Number(lng1));
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(Number(lat1))) * Math.cos(rad(Number(lat2))) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * EARTH_KM * Math.asin(Math.sqrt(a)) * 100) / 100;
}

/** Minutes to cover `km` at `kmph`, at least 1. */
export const travelMinutes = (km, kmph) => Math.max(1, Math.ceil(((km ?? 0) / kmph) * 60));

/** A Google Maps directions link (works in any browser, no API key). */
export const mapsLink = (lat, lng) =>
  lat === null || lat === undefined || lng === null || lng === undefined
    ? null
    : `https://www.google.com/maps/dir/?api=1&destination=${Number(lat)},${Number(lng)}`;
