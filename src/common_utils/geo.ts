// The location index (Redis GEO) cannot hold a latitude beyond this, so no position past it is accepted anywhere.
export const MAX_LATITUDE = 85.05112878;

export interface Point {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_000;
const ROAD_FACTOR = 1.3;
const SPEED_MPS = 6.9;
const rad = (deg: number) => (deg * Math.PI) / 180;

export function haversine(a: Point, b: Point): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function travelSeconds(a: Point, b: Point): number {
  return (haversine(a, b) * ROAD_FACTOR) / SPEED_MPS;
}

export function metresToLat(m: number): number {
  return m / 111_320;
}

export function metresToLng(m: number, lat: number): number {
  return m / (111_320 * Math.max(0.01, Math.cos(rad(lat))));
}

export function randomPointNear(center: Point, maxM: number): Point {
  // sqrt keeps the distribution uniform over the disc area rather than clustered at the centre
  const r = maxM * Math.sqrt(Math.random());
  const theta = Math.random() * 2 * Math.PI;
  return {
    lat: center.lat + metresToLat(r * Math.cos(theta)),
    lng: center.lng + metresToLng(r * Math.sin(theta), center.lat),
  };
}
