import type { LatLng } from '../types';

const EARTH_RADIUS_KM = 6371;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Computes great-circle Haversine distance in kilometers between two coordinates.
 */
export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Computes initial bearing in degrees (0..360) from point a to point b.
 */
export function bearingDeg(a: LatLng, b: LatLng): number {
  const dLng = toRad(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(toRad(b.lat));
  const x =
    Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) -
    Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(dLng);
  const brng = (Math.atan2(y, x) * 180) / Math.PI;
  return (brng + 360) % 360;
}

/**
 * Spatial grid cell key (~1.1 km latitude cell size at cellSizeDeg = 0.01).
 */
export const GRID_CELL_DEG = 0.01;

export function gridCellCoords(lat: number, lng: number, cellDeg = GRID_CELL_DEG): [number, number] {
  return [Math.floor(lat / cellDeg), Math.floor(lng / cellDeg)];
}

export function gridCellKey(latIdx: number, lngIdx: number): string {
  return `${latIdx}:${lngIdx}`;
}

/**
 * Returns all grid cell keys intersecting a circle of radiusKm centered at (lat, lng).
 */
export function cellsInRadius(
  lat: number,
  lng: number,
  radiusKm: number,
  cellDeg = GRID_CELL_DEG
): string[] {
  const latDeltaDeg = radiusKm / 111.0;
  const cosLat = Math.max(0.01, Math.abs(Math.cos(toRad(lat))));
  const lngDeltaDeg = radiusKm / (111.0 * cosLat);

  const minLatIdx = Math.floor((lat - latDeltaDeg) / cellDeg);
  const maxLatIdx = Math.floor((lat + latDeltaDeg) / cellDeg);
  const minLngIdx = Math.floor((lng - lngDeltaDeg) / cellDeg);
  const maxLngIdx = Math.floor((lng + lngDeltaDeg) / cellDeg);

  const keys: string[] = [];
  for (let li = minLatIdx; li <= maxLatIdx; li++) {
    for (let gi = minLngIdx; gi <= maxLngIdx; gi++) {
      keys.push(gridCellKey(li, gi));
    }
  }
  return keys;
}

/**
 * Round a floating point number cleanly (default 2 decimals for currency).
 */
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
