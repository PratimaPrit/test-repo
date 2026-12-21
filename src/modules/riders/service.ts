import type { Deps } from '../../container.js';
import { countPendingOffersOfRider } from '../../db/query/offers.js';
import { findActiveOrdersOfRider } from '../../db/query/orders.js';
import { findRider } from '../../db/query/riders.js';
import type { RiderRow } from '../../db/schema/index.js';
import { AppError } from '../../shared/errors.js';
import { pickupOf } from '../orders/points.js';
import { routeFor, type Stop } from '../tracking/eta.js';
import type { RiderPosition } from './locationStore.js';

type RiderDeps = Pick<Deps, 'db' | 'locations'>;

export interface RiderState {
  rider: RiderRow;
  pendingOffers: number;
  position: RiderPosition | null;
}

export async function getRiderState(deps: RiderDeps, riderId: string): Promise<RiderState> {
  const [rider, pendingOffers, position] = await Promise.all([
    findRider(deps.db.orm, riderId),
    countPendingOffersOfRider(deps.db.orm, riderId),
    deps.locations.position(riderId),
  ]);
  if (!rider) throw new AppError('NOT_FOUND', 'Rider not found');
  return { rider, pendingOffers, position };
}

export interface RiderRoute {
  stops: Stop[];
  // false when the rider is offline: the stop order is still valid, the times are not
  timed: boolean;
}

export async function getRiderRoute(deps: RiderDeps, riderId: string): Promise<RiderRoute> {
  const [active, position] = await Promise.all([
    findActiveOrdersOfRider(deps.db.orm, riderId),
    deps.locations.position(riderId),
  ]);
  if (active.length === 0) return { stops: [], timed: position !== null };
  return { stops: routeFor(position ?? pickupOf(active[0]), active).stops, timed: position !== null };
}
