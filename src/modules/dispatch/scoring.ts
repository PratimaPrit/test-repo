import type { OrderRow } from '../../db/schema/index.js';
import { haversine, type Point } from '../../shared/geo.js';
import { dropoffOf, pickupOf } from '../orders/points.js';
import { routeFor } from '../tracking/eta.js';

const BATCH_PICKUP_M = 500;
const BATCH_DROPOFF_M = 3000;
const DETOUR_WEIGHT = 0.5;

export interface Candidate {
  riderId: string;
  position: Point;
  distM: number;
  activeOrders: readonly OrderRow[];
}

export interface Ranked {
  riderId: string;
  distM: number;
  // metres-equivalent; lower is better
  cost: number;
  batchedWith: string | null;
}

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function score(order: OrderRow, candidate: Candidate, surge: number): Ranked {
  const { riderId, distM, activeOrders, position } = candidate;
  if (activeOrders.length === 0) return { riderId, distM, cost: distM, batchedWith: null };

  // batchable: an order the rider has not collected yet, from (nearly) the same place, going (nearly) the same way
  const partner = activeOrders
    .filter((a) => a.status === 'READY' && haversine(pickupOf(a), pickupOf(order)) <= BATCH_PICKUP_M)
    .map((a) => ({ id: a.id, detourM: haversine(dropoffOf(a), dropoffOf(order)) }))
    .filter((a) => a.detourM <= BATCH_DROPOFF_M)
    .sort((a, b) => a.detourM - b.detourM)[0];
  if (partner) {
    // under surge batching is preferred over waiting for an idle rider
    const cost = (distM + DETOUR_WEIGHT * partner.detourM) / clamp(surge, 1, 3);
    return { riderId, distM, cost, batchedWith: partner.id };
  }

  const current = routeFor(position, activeOrders);
  return { riderId, distM, cost: current.lengthM + haversine(current.end, pickupOf(order)), batchedWith: null };
}

export function rank(order: OrderRow, candidates: readonly Candidate[], surge: number): Ranked[] {
  return candidates
    .map((candidate) => score(order, candidate, surge))
    .sort((a, b) => a.cost - b.cost || a.distM - b.distM || a.riderId.localeCompare(b.riderId));
}
