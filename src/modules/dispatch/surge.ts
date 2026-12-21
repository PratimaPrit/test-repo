import type { Deps } from '../../container.js';
import { countWaitingOrders } from '../../db/query/orders.js';
import { countRidersWithFreeSlot } from '../../db/query/riders.js';
import type { SurgeLevel } from '../../shared/enums.js';
import { metresToLat, metresToLng, type Point } from '../../shared/geo.js';
import type { SurgeReading } from './schemas.js';

const AREA_M = 3000;
const RIDER_SAMPLE = 200;
const CACHE_MS = 5000;
const CELL_DEG = 0.02;
// surge_ratio is numeric(6,2)
const MAX_RATIO = 9999;

const levelOf = (ratio: number): SurgeLevel => (ratio <= 1 ? 'normal' : ratio <= 1.5 ? 'busy' : 'surge');

// Demand over supply around a point: waiting orders per rider with a free slot.
export async function surgeAt(deps: Pick<Deps, 'db' | 'redis' | 'locations'>, point: Point): Promise<SurgeReading> {
  const cacheKey = `tomato:surge:${Math.round(point.lat / CELL_DEG)}:${Math.round(point.lng / CELL_DEG)}`;
  const cached = await deps.redis.get(cacheKey);
  if (cached !== null) return JSON.parse(cached) as SurgeReading;

  const dLat = metresToLat(AREA_M);
  const dLng = metresToLng(AREA_M, point.lat);
  const nearby = await deps.locations.nearby(point, AREA_M, RIDER_SAMPLE);
  const [waiting, free] = await Promise.all([
    countWaitingOrders(deps.db.orm, {
      minLat: point.lat - dLat,
      maxLat: point.lat + dLat,
      minLng: point.lng - dLng,
      maxLng: point.lng + dLng,
    }),
    nearby.length === 0 ? 0 : countRidersWithFreeSlot(deps.db.orm, nearby.map((rider) => rider.id)),
  ]);
  const ratio = Math.min(MAX_RATIO, Math.round((waiting / Math.max(1, free)) * 100) / 100);
  const reading: SurgeReading = { waiting_orders: waiting, free_riders: free, ratio, level: levelOf(ratio) };
  await deps.redis.set(cacheKey, JSON.stringify(reading), 'PX', CACHE_MS);
  return reading;
}
