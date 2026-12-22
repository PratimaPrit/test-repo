import type { SurgeResponse } from '../../../api_models/dispatch.js';
import type { SurgeLevel } from '../../../common_enums/enums.js';
import { metresToLat, metresToLng, type Point } from '../../../common_utils/geo.js';
import { countWaitingOrders } from '../../../storage_impl/orders.js';
import { countRidersWithFreeSlot } from '../../../storage_impl/riders.js';
import type { AppState } from '../../routes/app.js';

const AREA_M = 3000;
const RIDER_SAMPLE = 200;
const CACHE_SECONDS = 5;
const CELL_DEG = 0.02;
// surge_ratio is numeric(6,2)
const MAX_RATIO = 9999;

const levelOf = (ratio: number): SurgeLevel => (ratio <= 1 ? 'normal' : ratio <= 1.5 ? 'busy' : 'surge');

// Demand over supply around a point: waiting orders per rider with a free slot.
export async function surgeAt(
  state: Pick<AppState, 'store' | 'redis' | 'locations'>,
  point: Point,
): Promise<SurgeResponse> {
  const cacheKey = `surge:${Math.round(point.lat / CELL_DEG)}:${Math.round(point.lng / CELL_DEG)}`;
  const cached = await state.redis.getAndDeserializeKey<SurgeResponse>(cacheKey);
  return cached ?? measure(state, point, cacheKey);
}

async function measure(
  state: Pick<AppState, 'store' | 'redis' | 'locations'>,
  point: Point,
  cacheKey: string,
): Promise<SurgeResponse> {
  const dLat = metresToLat(AREA_M);
  const dLng = metresToLng(AREA_M, point.lat);
  const { riders: nearby } = await state.locations.nearby(point, AREA_M, RIDER_SAMPLE);
  const [waiting, free] = await Promise.all([
    countWaitingOrders(state.store.conn, {
      minLat: point.lat - dLat,
      maxLat: point.lat + dLat,
      minLng: point.lng - dLng,
      maxLng: point.lng + dLng,
    }),
    nearby.length === 0
      ? 0
      : countRidersWithFreeSlot(
          state.store.conn,
          nearby.map((rider) => rider.id),
        ),
  ]);
  const ratio = Math.min(MAX_RATIO, Math.round((waiting / Math.max(1, free)) * 100) / 100);
  const reading: SurgeResponse = { waiting_orders: waiting, free_riders: free, ratio, level: levelOf(ratio) };
  await state.redis.serializeAndSetKeyWithExpiry(cacheKey, reading, CACHE_SECONDS);
  return reading;
}
