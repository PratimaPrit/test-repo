import { SYSTEM, type UserActor } from '../../domain_models/actor.js';
import type { Offer, OfferRef } from '../../domain_models/offer.js';
import type { Order } from '../../domain_models/order.js';
import { pgErrorOf } from '../../storage_impl/database/store.js';
import {
  expirePendingOffer,
  findOffer,
  findOpenOffersOfRider,
  findPendingOffersOfRider,
  hasPendingOffer,
  insertOffer,
  lockOffer,
  resolveOffer,
  roundHasOffers,
} from '../../storage_impl/offers.js';
import { insertOrderEvent } from '../../storage_impl/order_events.js';
import {
  advanceDispatchRound,
  assignRider,
  findActiveOrdersOfRiders,
  findOrder,
  findOtherActiveOrderIds,
  lockOrder,
  recordSurge,
  setBatch,
} from '../../storage_impl/orders.js';
import { insertOutbox } from '../../storage_impl/outbox.js';
import type { NearbyRider } from '../../storage_impl/redis/rider_locations.js';
import { confirmSlot, findEligibleRiders, releaseSlot, reserveSlot } from '../../storage_impl/riders.js';
import type { AppState } from '../routes/app.js';
import { clamp, rank, type Candidate } from './dispatch/scoring.js';
import { surgeAt } from './dispatch/surge.js';
import { generateId, type OfferId, type OrderId, type RiderId } from '../../common_utils/id_type.js';

const FIRST_SAMPLE = 30;
const MAX_SAMPLE = 2000;
const UNIQUE_VIOLATION = '23505';
// slack so the delayed job fires after the database clock has passed expires_at
const EXPIRY_JOB_SLACK_MS = 250;

type DispatchDeps = Pick<AppState, 'store' | 'redis' | 'locations' | 'conf'>;

export type DispatchOutcome = 'offered' | 'not_dispatchable' | 'no_candidates';

const dispatchable = (order: Order | undefined): order is Order =>
  order !== undefined && order.status === 'READY' && order.riderId === null;

async function candidatesAmong(state: DispatchDeps, order: Order, nearby: readonly NearbyRider[]): Promise<Candidate[]> {
  if (nearby.length === 0) return [];
  const { conn } = state.store;
  const eligible = await findEligibleRiders(conn, nearby.map((rider) => rider.id), order.id, order.dispatchRound);
  if (eligible.length === 0) return [];
  const eligibleIds = new Set(eligible.map((rider) => rider.id));
  const activeByRider = Map.groupBy(await findActiveOrdersOfRiders(conn, [...eligibleIds]), (active) => active.riderId);
  return nearby
    .filter((rider) => eligibleIds.has(rider.id))
    .map((rider) => ({
      riderId: rider.id,
      position: { lat: rider.lat, lng: rider.lng },
      distM: rider.distM,
      activeOrders: activeByRider.get(rider.id) ?? [],
    }));
}

// Widen the search until someone is eligible. A full sample means nearer-but-busy riders may be hiding
// free ones at the same radius, so the sample grows before the radius does.
async function findCandidates(state: DispatchDeps, order: Order, surge: number): Promise<Candidate[]> {
  const { DISPATCH_RADIUS_M, DISPATCH_MAX_RADIUS_M } = state.conf;
  let radius = Math.min(DISPATCH_MAX_RADIUS_M, DISPATCH_RADIUS_M * clamp(Math.ceil(surge), 1, 3));
  let sample = FIRST_SAMPLE;
  for (;;) {
    const nearby = await state.locations.nearby(order.pickup, radius, sample);
    const candidates = await candidatesAmong(state, order, nearby.riders);
    if (candidates.length > 0) return candidates;
    // more riders may sit just past the sample (behind busy or offline ones): look further in this radius before widening it
    if (nearby.truncated && sample < MAX_SAMPLE) sample *= 4;
    else if (radius < DISPATCH_MAX_RADIUS_M) radius = Math.min(DISPATCH_MAX_RADIUS_M, radius * 2);
    else return [];
  }
}

export async function dispatchOrder(state: DispatchDeps, orderId: OrderId): Promise<DispatchOutcome> {
  const { conn } = state.store;
  const order = await findOrder(conn, orderId);
  if (!dispatchable(order) || (await hasPendingOffer(conn, orderId))) return 'not_dispatchable';

  const surge = await surgeAt(state, order.pickup);
  if (order.surgeRatio === null) await recordSurge(conn, orderId, surge.ratio);

  const candidates = await findCandidates(state, order, surge.ratio);
  if (candidates.length === 0) {
    // everyone reachable was already tried this round: start a new round so riders who timed out are eligible again
    if (await roundHasOffers(conn, orderId, order.dispatchRound)) await advanceDispatchRound(conn, orderId, order.dispatchRound);
    return 'no_candidates';
  }
  const ranked = rank(order, candidates, surge.ratio);

  try {
    return await state.store.transaction(async (tx) => {
      const locked = await lockOrder(tx, orderId);
      if (!dispatchable(locked) || (await hasPendingOffer(tx, orderId))) return 'not_dispatchable';
      for (const choice of ranked) {
        // the offer holds one capacity slot until it is accepted, expires or is cancelled
        if (!(await reserveSlot(tx, choice.riderId))) continue;
        const offer = await insertOffer(
          tx,
          {
            id: generateId('offer'),
            orderId,
            riderId: choice.riderId,
            round: locked.dispatchRound,
            distanceM: Math.round(choice.distM),
            batchedWith: choice.batchedWith,
          },
          state.conf.OFFER_TTL_MS,
        );
        await insertOrderEvent(tx, {
          orderId,
          type: 'offer',
          actor: SYSTEM,
          meta: { offer_id: offer.id, rider_id: offer.riderId, outcome: 'created' },
        });
        await insertOutbox(
          tx,
          'offer.expire',
          { offer_id: offer.id, order_id: orderId },
          state.conf.OFFER_TTL_MS + EXPIRY_JOB_SLACK_MS,
        );
        return 'offered';
      }
      return 'no_candidates';
    });
  } catch (err) {
    // offers_one_pending_per_order: another worker placed the offer first
    if (pgErrorOf(err)?.code === UNIQUE_VIOLATION) return 'not_dispatchable';
    throw err;
  }
}

export type AcceptResult =
  | { outcome: 'accepted'; offer: Offer; order: Order }
  | { outcome: 'not_found' }
  | { outcome: 'unavailable' };

export async function acceptOffer(state: Pick<AppState, 'store'>, rider: UserActor, offerId: OfferId): Promise<AcceptResult> {
  const found = await findOffer(state.store.conn, offerId);
  if (found?.riderId !== rider.id) return { outcome: 'not_found' };
  const { orderId, riderId } = found;

  // The rejecting branches commit their cleanup, which is why they are results and not thrown errors.
  return state.store.transaction(async (tx): Promise<AcceptResult> => {
    const order = await lockOrder(tx, orderId);
    const offer = await lockOffer(tx, offerId);
    if (!order) return { outcome: 'not_found' };
    if (offer.status === 'ACCEPTED') return { outcome: 'accepted', offer, order };
    if (offer.status !== 'PENDING') return { outcome: 'unavailable' };

    if (offer.due) {
      await resolveOffer(tx, offerId, 'EXPIRED');
      await releaseSlot(tx, riderId);
      await insertOrderEvent(tx, { orderId, type: 'offer', actor: SYSTEM, meta: { offer_id: offerId, rider_id: riderId, outcome: 'expired' } });
      await insertOutbox(tx, 'dispatch.requested', { order_id: orderId });
      return { outcome: 'unavailable' };
    }
    if (!dispatchable(order)) {
      await resolveOffer(tx, offerId, 'CANCELLED');
      await releaseSlot(tx, riderId);
      return { outcome: 'unavailable' };
    }

    await resolveOffer(tx, offerId, 'ACCEPTED');
    let assigned = await assignRider(tx, orderId, riderId);
    const others = await findOtherActiveOrderIds(tx, riderId, orderId);
    if (offer.batchedWith !== null && others.includes(offer.batchedWith)) {
      const partner = await lockOrder(tx, offer.batchedWith);
      const batchId = partner?.batchId ?? generateId('batch');
      await setBatch(tx, [orderId, offer.batchedWith], batchId);
      assigned = { ...assigned, batchId };
    }
    await confirmSlot(tx, riderId);
    await insertOrderEvent(tx, { orderId, type: 'assignment', actor: rider, meta: { offer_id: offerId, batched_with: offer.batchedWith } });
    await insertOutbox(tx, 'order.event', { type: 'assignment', order_id: orderId });
    for (const otherId of others) await insertOutbox(tx, 'order.event', { type: 'route', order_id: otherId });
    return { outcome: 'accepted', offer: { ...offer, status: 'ACCEPTED' }, order: assigned };
  });
}

async function expire(state: Pick<AppState, 'store'>, { id, orderId }: OfferRef, mode: 'due' | 'force'): Promise<boolean> {
  return state.store.transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const expired = await expirePendingOffer(tx, id, mode);
    if (!expired) return false;
    await releaseSlot(tx, expired.riderId);
    await insertOrderEvent(tx, { orderId, type: 'offer', actor: SYSTEM, meta: { offer_id: id, rider_id: expired.riderId, outcome: 'expired' } });
    await insertOutbox(tx, 'dispatch.requested', { order_id: orderId });
    return true;
  });
}

export const expireOffer = (state: Pick<AppState, 'store'>, offer: OfferRef) => expire(state, offer, 'due');

// A rider that stopped pinging cannot answer: move their pending offers on without waiting for the TTL.
export async function expireOffersForRider(state: Pick<AppState, 'store'>, riderId: RiderId): Promise<void> {
  for (const offer of await findPendingOffersOfRider(state.store.conn, riderId)) await expire(state, offer, 'force');
}

export const listOpenOffers = (state: Pick<AppState, 'store'>, riderId: RiderId) => findOpenOffersOfRider(state.store.conn, riderId);
