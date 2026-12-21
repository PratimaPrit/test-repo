import { haversine, type Point } from '../../../common_utils/geo.js';
import type { Order } from '../../../domain_models/order.js';
import { routeFor } from '../tracking/eta.js';
import type { OrderId, RiderId } from '../../../common_utils/id_type.js';

const BATCH_PICKUP_M = 500;
const BATCH_DROPOFF_M = 3000;
const DETOUR_WEIGHT = 0.5;

export interface Candidate {
  riderId: RiderId;
  position: Point;
  distM: number;
  activeOrders: readonly Order[];
}

export interface Ranked {
  riderId: RiderId;
  distM: number;
  // metres-equivalent; lower is better
  cost: number;
  batchedWith: OrderId | null;
}

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function score(order: Order, candidate: Candidate, surge: number): Ranked {
  const { riderId, distM, activeOrders, position } = candidate;
  // batchable: an order the rider has not collected yet, from (nearly) the same place, going (nearly) the same way
  const partner = activeOrders
    .filter((a) => a.status === 'READY' && haversine(a.pickup, order.pickup) <= BATCH_PICKUP_M)
    .map((a) => ({ id: a.id, detourM: haversine(a.dropoff, order.dropoff) }))
    .filter((a) => a.detourM <= BATCH_DROPOFF_M)
    .sort((a, b) => a.detourM - b.detourM)[0];
  if (activeOrders.length === 0) {
    return { riderId, distM, cost: distM, batchedWith: null };
  } else if (partner) {
    // under surge batching is preferred over waiting for an idle rider
    const cost = (distM + DETOUR_WEIGHT * partner.detourM) / clamp(surge, 1, 3);
    return { riderId, distM, cost, batchedWith: partner.id };
  } else {
    const current = routeFor(position, activeOrders);
    return { riderId, distM, cost: current.lengthM + haversine(current.end, order.pickup), batchedWith: null };
  }
}

export function rank(order: Order, candidates: readonly Candidate[], surge: number): Ranked[] {
  return candidates
    .map((candidate) => score(order, candidate, surge))
    .sort((a, b) => a.cost - b.cost || a.distM - b.distM || a.riderId.localeCompare(b.riderId));
}
