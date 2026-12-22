import { startLoop, type Loop } from '../../common_utils/loop.js';
import { findDuePendingOffers } from '../../storage_impl/offers.js';
import { findUndispatchedOrderIds } from '../../storage_impl/orders.js';
import { expireOffer, expireOffersForRider } from '../core/dispatch.js';
import type { AppState } from '../routes/app.js';

const OFFLINE_SWEEP_MS = 5000;
const EXPIRY_BATCH = 200;
const REDISPATCH_BATCH = 500;

type SweepDeps = Pick<AppState, 'store' | 'queue' | 'locations' | 'conf' | 'log'>;

// Reconciliation: whatever the queue lost or has not retried yet is found again from the tables.
export async function sweepDispatch(state: SweepDeps): Promise<void> {
  const { conn } = state.store;
  for (const offer of await findDuePendingOffers(conn, EXPIRY_BATCH)) await expireOffer(state, offer);
  // oldest first, so under surge the longest-waiting order gets the next free rider
  for (const orderId of await findUndispatchedOrderIds(conn, REDISPATCH_BATCH))
    await state.queue.requestDispatch(orderId);
}

export async function sweepOfflineRiders(state: SweepDeps): Promise<void> {
  for (const riderId of await state.locations.sweepOffline()) await expireOffersForRider(state, riderId);
}

export function startSweepers(state: SweepDeps): Loop[] {
  return [
    startLoop('dispatch-sweep', state.conf.DISPATCH_SWEEP_MS, state.log, () => sweepDispatch(state)),
    startLoop('offline-sweep', OFFLINE_SWEEP_MS, state.log, () => sweepOfflineRiders(state)),
  ];
}
