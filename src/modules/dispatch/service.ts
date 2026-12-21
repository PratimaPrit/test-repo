import { randomUUID } from 'node:crypto';
import type { Deps } from '../../container.js';
import { pgErrorOf } from '../../db/client.js';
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
  type OfferRef,
} from '../../db/query/offers.js';
import { insertOrderEvent } from '../../db/query/orderEvents.js';
import {
  advanceDispatchRound,
  assignRider,
  findActiveOrdersOfRiders,
  findOrder,
  findOtherActiveOrderIds,
  lockOrder,
  recordSurge,
  setBatch,
} from '../../db/query/orders.js';
import { insertOutbox } from '../../db/query/outbox.js';
import { confirmSlot, findEligibleRiders, releaseSlot, reserveSlot } from '../../db/query/riders.js';
import type { OfferRow, OrderRow } from '../../db/schema/index.js';
import { SYSTEM, type UserActor } from '../../shared/actor.js';
import type { NearbyRider } from '../riders/locationStore.js';
import { pickupOf } from '../orders/points.js';
import { clamp, rank, type Candidate } from './scoring.js';
import { surgeAt } from './surge.js';

const FIRST_SAMPLE = 30;
const MAX_SAMPLE = 2000;
const UNIQUE_VIOLATION = '23505';
// slack so the delayed job fires after the database clock has passed expires_at
const EXPIRY_JOB_SLACK_MS = 250;

type DispatchDeps = Pick<Deps, 'db' | 'redis' | 'locations' | 'config'>;

export type DispatchOutcome = 'offered' | 'not_dispatchable' | 'no_candidates';

const dispatchable = (order: OrderRow | undefined): order is OrderRow =>
  order !== undefined && order.status === 'READY' && order.riderId === null;

async function candidatesAmong(deps: DispatchDeps, order: OrderRow, nearby: readonly NearbyRider[]): Promise<Candidate[]> {
  if (nearby.length === 0) return [];
  const { orm } = deps.db;
  const eligible = await findEligibleRiders(orm, nearby.map((rider) => rider.id), order.id, order.dispatchRound);
  if (eligible.length === 0) return [];
  const eligibleIds = new Set(eligible.map((rider) => rider.userId));
  const activeByRider = Map.groupBy(await findActiveOrdersOfRiders(orm, [...eligibleIds]), (active) => active.riderId);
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
async function findCandidates(deps: DispatchDeps, order: OrderRow, surge: number): Promise<Candidate[]> {
  const { DISPATCH_RADIUS_M, DISPATCH_MAX_RADIUS_M } = deps.config;
  let radius = Math.min(DISPATCH_MAX_RADIUS_M, DISPATCH_RADIUS_M * clamp(Math.ceil(surge), 1, 3));
  let sample = FIRST_SAMPLE;
  for (;;) {
    const nearby = await deps.locations.nearby(pickupOf(order), radius, sample);
    const candidates = await candidatesAmong(deps, order, nearby);
    if (candidates.length > 0) return candidates;
    if (nearby.length === sample && sample < MAX_SAMPLE) sample *= 4;
    else if (radius < DISPATCH_MAX_RADIUS_M) radius = Math.min(DISPATCH_MAX_RADIUS_M, radius * 2);
    else return [];
  }
}

export async function dispatchOrder(deps: DispatchDeps, orderId: string): Promise<DispatchOutcome> {
  const { orm } = deps.db;
  const order = await findOrder(orm, orderId);
  if (!dispatchable(order) || (await hasPendingOffer(orm, orderId))) return 'not_dispatchable';

  const surge = await surgeAt(deps, pickupOf(order));
  if (order.surgeRatio === null) await recordSurge(orm, orderId, surge.ratio);

  const candidates = await findCandidates(deps, order, surge.ratio);
  if (candidates.length === 0) {
    // everyone reachable was already tried this round: start a new round so riders who timed out are eligible again
    if (await roundHasOffers(orm, orderId, order.dispatchRound)) await advanceDispatchRound(orm, orderId, order.dispatchRound);
    return 'no_candidates';
  }
  const ranked = rank(order, candidates, surge.ratio);

  try {
    return await deps.db.tx(async (tx) => {
      const locked = await lockOrder(tx, orderId);
      if (!dispatchable(locked) || (await hasPendingOffer(tx, orderId))) return 'not_dispatchable';
      for (const choice of ranked) {
        // the offer holds one capacity slot until it is accepted, expires or is cancelled
        if (!(await reserveSlot(tx, choice.riderId))) continue;
        const offer = await insertOffer(
          tx,
          {
            id: randomUUID(),
            orderId,
            riderId: choice.riderId,
            round: locked.dispatchRound,
            distanceM: Math.round(choice.distM),
            batchedWith: choice.batchedWith,
          },
          deps.config.OFFER_TTL_MS,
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
          deps.config.OFFER_TTL_MS + EXPIRY_JOB_SLACK_MS,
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
  | { outcome: 'accepted'; offer: OfferRow; order: OrderRow }
  | { outcome: 'not_found' }
  | { outcome: 'unavailable' };

export async function acceptOffer(deps: Pick<Deps, 'db'>, rider: UserActor, offerId: string): Promise<AcceptResult> {
  const found = await findOffer(deps.db.orm, offerId);
  if (found?.riderId !== rider.id) return { outcome: 'not_found' };
  const { orderId, riderId } = found;

  // The rejecting branches commit their cleanup, which is why they are results and not thrown errors.
  return deps.db.tx(async (tx): Promise<AcceptResult> => {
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
      const batchId = partner?.batchId ?? randomUUID();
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

async function expire(deps: Pick<Deps, 'db'>, { id, orderId }: OfferRef, mode: 'due' | 'force'): Promise<boolean> {
  return deps.db.tx(async (tx) => {
    await lockOrder(tx, orderId);
    const expired = await expirePendingOffer(tx, id, mode);
    if (!expired) return false;
    await releaseSlot(tx, expired.riderId);
    await insertOrderEvent(tx, { orderId, type: 'offer', actor: SYSTEM, meta: { offer_id: id, rider_id: expired.riderId, outcome: 'expired' } });
    await insertOutbox(tx, 'dispatch.requested', { order_id: orderId });
    return true;
  });
}

export const expireOffer = (deps: Pick<Deps, 'db'>, offer: OfferRef) => expire(deps, offer, 'due');

// A rider that stopped pinging cannot answer: move their pending offers on without waiting for the TTL.
export async function expireOffersForRider(deps: Pick<Deps, 'db'>, riderId: string): Promise<void> {
  for (const offer of await findPendingOffersOfRider(deps.db.orm, riderId)) await expire(deps, offer, 'force');
}

export const listOpenOffers = (deps: Pick<Deps, 'db'>, riderId: string) => findOpenOffersOfRider(deps.db.orm, riderId);
