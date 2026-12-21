import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import type { Rider } from '../../domain_models/rider.js';
import { countPendingOffersOfRider } from '../../storage_impl/offers.js';
import { findActiveOrdersOfRider } from '../../storage_impl/orders.js';
import type { RiderPosition } from '../../storage_impl/redis/rider_locations.js';
import { findRider } from '../../storage_impl/riders.js';
import type { AppState } from '../routes/app.js';
import { routeFor, type Stop } from './tracking/eta.js';
import type { RiderId } from '../../common_utils/id_type.js';

type RiderDeps = Pick<AppState, 'store' | 'locations'>;

export interface RiderState {
  rider: Rider;
  pendingOffers: number;
  position: RiderPosition | null;
}

export async function getRiderState(state: RiderDeps, riderId: RiderId): Promise<RiderState> {
  const [rider, pendingOffers, position] = await Promise.all([
    findRider(state.store.conn, riderId),
    countPendingOffersOfRider(state.store.conn, riderId),
    state.locations.position(riderId),
  ]);
  if (!rider) throw new ApiErrorResponse('NOT_FOUND', 'Rider not found');
  return { rider, pendingOffers, position };
}

export interface RiderRoute {
  stops: Stop[];
  // false when the rider is offline: the stop order is still valid, the times are not
  timed: boolean;
}

export async function getRiderRoute(state: RiderDeps, riderId: RiderId): Promise<RiderRoute> {
  const [active, position] = await Promise.all([
    findActiveOrdersOfRider(state.store.conn, riderId),
    state.locations.position(riderId),
  ]);
  if (active.length === 0) return { stops: [], timed: position !== null };
  return { stops: routeFor(position ?? active[0].pickup, active).stops, timed: position !== null };
}
