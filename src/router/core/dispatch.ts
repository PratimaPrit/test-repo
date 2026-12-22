import { SYSTEM, type UserActor } from '../../domain_models/actor.js';
import type { Offer, OfferRef } from '../../domain_models/offer.js';
import type { Order } from '../../domain_models/order.js';
import { pgErrorOf, type Transaction } from '../../storage_impl/database/store.js';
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
import { clamp, rank, type Candidate, type Ranked } from './dispatch/scoring.js';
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

async function candidatesAmong(
  state: DispatchDeps,
  order: Order,
  nearby: readonly NearbyRider[],
): Promise<Candidate[]> {
  const { conn } = state.store;
  const eligible =
    nearby.length === 0
      ? []
      : await findEligibleRiders(
          conn,
          nearby.map((rider) => rider.id),
          order.id,
          order.dispatchRound,
        );
  const eligibleIds = new Set(eligible.map((rider) => rider.id));
  const active = eligibleIds.size === 0 ? [] : await findActiveOrdersOfRiders(conn, [...eligibleIds]);
  const activeByRider = Map.groupBy(active, (held) => held.riderId);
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
  let candidates: Candidate[] = [];
  let searching = true;
  while (searching) {
    const nearby = await state.locations.nearby(order.pickup, radius, sample);
    candidates = await candidatesAmong(state, order, nearby.riders);
    // more riders may sit just past the sample (behind busy or offline ones): look further in this radius before widening it
    if (candidates.length > 0) searching = false;
    else if (nearby.truncated && sample < MAX_SAMPLE) sample *= 4;
    else if (radius < DISPATCH_MAX_RADIUS_M) radius = Math.min(DISPATCH_MAX_RADIUS_M, radius * 2);
    else searching = false;
  }
  return candidates;
}

export async function dispatchOrder(state: DispatchDeps, orderId: OrderId): Promise<DispatchOutcome> {
  const { conn } = state.store;
  const order = await findOrder(conn, orderId);
  return dispatchable(order) && !(await hasPendingOffer(conn, orderId))
    ? offerToBestRider(state, order)
    : 'not_dispatchable';
}

async function offerToBestRider(state: DispatchDeps, order: Order): Promise<DispatchOutcome> {
  const { conn } = state.store;
  const surge = await surgeAt(state, order.pickup);
  if (order.surgeRatio === null) await recordSurge(conn, order.id, surge.ratio);

  const candidates = await findCandidates(state, order, surge.ratio);
  // everyone reachable was already tried this round: start a new round so riders who timed out are eligible again
  if (candidates.length === 0 && (await roundHasOffers(conn, order.id, order.dispatchRound))) {
    await advanceDispatchRound(conn, order.id, order.dispatchRound);
  }
  return candidates.length === 0 ? 'no_candidates' : placeOffer(state, order.id, rank(order, candidates, surge.ratio));
}

async function placeOffer(state: DispatchDeps, orderId: OrderId, ranked: readonly Ranked[]): Promise<DispatchOutcome> {
  try {
    return await state.store.transaction(async (tx) => {
      const locked = await lockOrder(tx, orderId);
      return dispatchable(locked) && !(await hasPendingOffer(tx, orderId))
        ? offerFirstFree(state, tx, locked, ranked)
        : 'not_dispatchable';
    });
  } catch (err) {
    // offers_one_pending_per_order: another worker placed the offer first
    if (pgErrorOf(err)?.code !== UNIQUE_VIOLATION) throw err;
    return 'not_dispatchable';
  }
}

async function offerFirstFree(
  state: DispatchDeps,
  tx: Transaction,
  order: Order,
  ranked: readonly Ranked[],
): Promise<DispatchOutcome> {
  // the offer holds one capacity slot until it is accepted, expires or is cancelled
  let at = 0;
  while (at < ranked.length && !(await reserveSlot(tx, ranked[at].riderId))) at += 1;
  const choice = ranked.at(at);
  if (choice) {
    const offer = await insertOffer(
      tx,
      {
        id: generateId('offer'),
        orderId: order.id,
        riderId: choice.riderId,
        round: order.dispatchRound,
        distanceM: Math.round(choice.distM),
        batchedWith: choice.batchedWith,
      },
      state.conf.OFFER_TTL_MS,
    );
    await insertOrderEvent(tx, {
      orderId: order.id,
      type: 'offer',
      actor: SYSTEM,
      meta: { offer_id: offer.id, rider_id: offer.riderId, outcome: 'created' },
    });
    await insertOutbox(
      tx,
      'offer.expire',
      { offer_id: offer.id, order_id: order.id },
      state.conf.OFFER_TTL_MS + EXPIRY_JOB_SLACK_MS,
    );
  }
  return choice ? 'offered' : 'no_candidates';
}

export type AcceptResult =
  { outcome: 'accepted'; offer: Offer; order: Order } | { outcome: 'not_found' } | { outcome: 'unavailable' };

export async function acceptOffer(
  state: Pick<AppState, 'store'>,
  rider: UserActor,
  offerId: OfferId,
): Promise<AcceptResult> {
  const found = await findOffer(state.store.conn, offerId);
  return found?.riderId === rider.id
    ? state.store.transaction((tx) => settleOffer(tx, rider, found))
    : { outcome: 'not_found' };
}

// The rejecting branches commit their cleanup, which is why they are results and not thrown errors.
async function settleOffer(
  tx: Transaction,
  rider: UserActor,
  { id: offerId, orderId, riderId }: Offer,
): Promise<AcceptResult> {
  const order = await lockOrder(tx, orderId);
  const offer = await lockOffer(tx, offerId);
  if (!order) {
    return { outcome: 'not_found' };
  } else if (offer.status === 'ACCEPTED') {
    return { outcome: 'accepted', offer, order };
  } else if (offer.status !== 'PENDING') {
    return { outcome: 'unavailable' };
  } else if (offer.due) {
    await resolveOffer(tx, offerId, 'EXPIRED');
    await releaseSlot(tx, riderId);
    await insertOrderEvent(tx, {
      orderId,
      type: 'offer',
      actor: SYSTEM,
      meta: { offer_id: offerId, rider_id: riderId, outcome: 'expired' },
    });
    await insertOutbox(tx, 'dispatch.requested', { order_id: orderId }, 0);
    return { outcome: 'unavailable' };
  } else if (!dispatchable(order)) {
    await resolveOffer(tx, offerId, 'CANCELLED');
    await releaseSlot(tx, riderId);
    return { outcome: 'unavailable' };
  } else {
    await resolveOffer(tx, offerId, 'ACCEPTED');
    const assigned = await assignRider(tx, orderId, riderId);
    const others = await findOtherActiveOrderIds(tx, riderId, orderId);
    const batchId =
      offer.batchedWith !== null && others.includes(offer.batchedWith)
        ? await joinBatch(tx, orderId, offer.batchedWith)
        : assigned.batchId;
    await confirmSlot(tx, riderId);
    await insertOrderEvent(tx, {
      orderId,
      type: 'assignment',
      actor: rider,
      meta: { offer_id: offerId, batched_with: offer.batchedWith },
    });
    await insertOutbox(tx, 'order.event', { type: 'assignment', order_id: orderId }, 0);
    for (const otherId of others) await insertOutbox(tx, 'order.event', { type: 'route', order_id: otherId }, 0);
    return { outcome: 'accepted', offer: { ...offer, status: 'ACCEPTED' }, order: { ...assigned, batchId } };
  }
}

async function joinBatch(tx: Transaction, orderId: OrderId, partnerId: OrderId) {
  const partner = await lockOrder(tx, partnerId);
  const batchId = partner?.batchId ?? generateId('batch');
  await setBatch(tx, [orderId, partnerId], batchId);
  return batchId;
}

async function expire(
  state: Pick<AppState, 'store'>,
  { id, orderId }: OfferRef,
  mode: 'due' | 'force',
): Promise<boolean> {
  return state.store.transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const expired = await expirePendingOffer(tx, id, mode);
    if (expired) {
      await releaseSlot(tx, expired.riderId);
      await insertOrderEvent(tx, {
        orderId,
        type: 'offer',
        actor: SYSTEM,
        meta: { offer_id: id, rider_id: expired.riderId, outcome: 'expired' },
      });
      await insertOutbox(tx, 'dispatch.requested', { order_id: orderId }, 0);
    }
    return expired !== undefined;
  });
}

export const expireOffer = (state: Pick<AppState, 'store'>, offer: OfferRef) => expire(state, offer, 'due');

// A rider that stopped pinging cannot answer: move their pending offers on without waiting for the TTL.
export async function expireOffersForRider(state: Pick<AppState, 'store'>, riderId: RiderId): Promise<void> {
  for (const offer of await findPendingOffersOfRider(state.store.conn, riderId)) await expire(state, offer, 'force');
}

export const listOpenOffers = (state: Pick<AppState, 'store'>, riderId: RiderId) =>
  findOpenOffersOfRider(state.store.conn, riderId);
