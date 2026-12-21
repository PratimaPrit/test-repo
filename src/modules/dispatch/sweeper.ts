import type { Deps } from '../../container.js';
import { findDuePendingOffers } from '../../db/query/offers.js';
import { findUndispatchedOrderIds } from '../../db/query/orders.js';
import { startLoop, type Loop } from '../../shared/loop.js';
import { expireOffer, expireOffersForRider } from './service.js';

const OFFLINE_SWEEP_MS = 5000;
const EXPIRY_BATCH = 200;
const REDISPATCH_BATCH = 500;

type SweepDeps = Pick<Deps, 'db' | 'queue' | 'locations' | 'config' | 'log'>;

// Reconciliation: whatever the queue lost or has not retried yet is found again from the tables.
export async function sweepDispatch(deps: SweepDeps): Promise<void> {
  const { orm } = deps.db;
  for (const offer of await findDuePendingOffers(orm, EXPIRY_BATCH)) await expireOffer(deps, offer);
  // oldest first, so under surge the longest-waiting order gets the next free rider
  for (const orderId of await findUndispatchedOrderIds(orm, REDISPATCH_BATCH)) await deps.queue.requestDispatch(orderId);
}

export async function sweepOfflineRiders(deps: SweepDeps): Promise<void> {
  for (const riderId of await deps.locations.sweepOffline()) await expireOffersForRider(deps, riderId);
}

export function startSweepers(deps: SweepDeps): Loop[] {
  return [
    startLoop('dispatch-sweep', deps.config.DISPATCH_SWEEP_MS, deps.log, () => sweepDispatch(deps)),
    startLoop('offline-sweep', OFFLINE_SWEEP_MS, deps.log, () => sweepOfflineRiders(deps)),
  ];
}
