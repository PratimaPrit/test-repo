import { createHash, randomUUID } from 'node:crypto';
import type { Deps } from '../../container.js';
import type { Tx } from '../../db/client.js';
import { cancelPendingOffers, hasPendingOffer } from '../../db/query/offers.js';
import { insertOrderEvent } from '../../db/query/orderEvents.js';
import {
  findActiveOrdersOfRider,
  findOrder,
  findOrderByIdempotencyKey,
  findOtherActiveOrderIds,
  insertOrder,
  lockOrder,
  setOrderStatus,
  type EnteredStatus,
} from '../../db/query/orders.js';
import { insertOutbox } from '../../db/query/outbox.js';
import { finishActive, releaseSlot } from '../../db/query/riders.js';
import { findUser } from '../../db/query/users.js';
import type { OrderItem, OrderRow } from '../../db/schema/index.js';
import type { Actor, UserActor } from '../../shared/actor.js';
import { TERMINAL_STATUSES, type OrderStatus } from '../../shared/enums.js';
import { AppError } from '../../shared/errors.js';
import { travelSeconds, type Point } from '../../shared/geo.js';
import { estimate } from '../tracking/eta.js';
import type { CreateOrderBody } from './schemas.js';
import type { OrderView } from './serialize.js';
import { canMove, partyOf, performers, TRANSITIONS } from './stateMachine.js';

// prep + pickup dwell + travel + slack: what the customer is promised at checkout
const PROMISE_BASE_S = 900 + 120 + 300;

const notFound = () => new AppError('ORDER_NOT_FOUND', 'Order not found');

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function priced(body: CreateOrderBody): { items: OrderItem[]; total: number } {
  const given = body.items ?? [];
  const items = given.map((item) => ({ name: item.name, quantity: item.quantity ?? 1, price: item.price ?? 0 }));
  const itemised = given.some((item) => item.price !== undefined);
  const total = itemised ? items.reduce((sum, item) => sum + item.price * item.quantity, 0) : (body.total ?? 0);
  return { items, total: round2(total) };
}

export interface CreatedOrder {
  order: OrderRow;
  replayed: boolean;
}

export async function createOrder(
  deps: Pick<Deps, 'db'>,
  customer: UserActor<'customer'>,
  idempotencyKey: string,
  body: CreateOrderBody,
): Promise<CreatedOrder> {
  if (body.total === undefined && !body.items?.length) {
    throw new AppError('VALIDATION_ERROR', 'Provide at least one item or a total', [{ path: 'body', message: 'items or total is required' }]);
  }
  const { orm } = deps.db;
  const restaurant = await findUser(orm, body.restaurant_id);
  if (restaurant?.role !== 'restaurant' || restaurant.lat === null || restaurant.lng === null) {
    throw new AppError('NOT_FOUND', 'Restaurant not found');
  }
  const pickup: Point = { lat: restaurant.lat, lng: restaurant.lng };
  const dropoff = body.dropoff ?? (await storedLocation(deps, customer.id));
  const { items, total } = priced(body);
  const requestHash = createHash('sha256')
    .update(canonical({ restaurant_id: body.restaurant_id, items, total, dropoff: body.dropoff ?? null }))
    .digest('hex');

  const inserted = await deps.db.tx(async (tx) => {
    const order = await insertOrder(
      tx,
      {
        id: randomUUID(),
        customerId: customer.id,
        restaurantId: restaurant.id,
        status: 'PLACED',
        paymentStatus: 'pending',
        items,
        total,
        pickupLat: pickup.lat,
        pickupLng: pickup.lng,
        dropoffLat: dropoff.lat,
        dropoffLng: dropoff.lng,
        idempotencyKey,
        requestHash,
        dispatchRound: 0,
      },
      PROMISE_BASE_S + travelSeconds(pickup, dropoff),
    );
    if (order) {
      await insertOrderEvent(tx, { orderId: order.id, type: 'status', to: 'PLACED', actor: customer });
      await insertOutbox(tx, 'order.event', { type: 'status', order_id: order.id });
    }
    return order;
  });
  if (inserted) return { order: inserted, replayed: false };

  // ON CONFLICT DO NOTHING waited for the concurrent insert to commit, so the winner's row is visible now
  const existing = await findOrderByIdempotencyKey(orm, customer.id, idempotencyKey);
  if (existing?.requestHash !== requestHash) {
    throw new AppError('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request');
  }
  return { order: existing, replayed: true };
}

async function storedLocation(deps: Pick<Deps, 'db'>, userId: string): Promise<Point> {
  const user = await findUser(deps.db.orm, userId);
  if (user?.lat == null || user.lng == null) {
    throw new AppError('VALIDATION_ERROR', 'A dropoff location is required', [{ path: 'body/dropoff', message: 'is required' }]);
  }
  return { lat: user.lat, lng: user.lng };
}

export interface TrackingContext {
  riderPos: Point | null;
  siblings: OrderRow[];
}

export async function trackingContext(deps: Pick<Deps, 'db' | 'locations'>, order: OrderRow): Promise<TrackingContext> {
  if (order.riderId === null || TERMINAL_STATUSES.includes(order.status)) return { riderPos: null, siblings: [] };
  const [riderPos, active] = await Promise.all([
    deps.locations.position(order.riderId),
    findActiveOrdersOfRider(deps.db.orm, order.riderId),
  ]);
  return { riderPos, siblings: active.filter((other) => other.id !== order.id) };
}

export async function viewOf(deps: Pick<Deps, 'db' | 'locations'>, order: OrderRow): Promise<OrderView> {
  const { riderPos, siblings } = await trackingContext(deps, order);
  return { order, etaSeconds: estimate(order, riderPos, siblings, Date.now()) };
}

// Readable by the order's parties and by a rider currently holding an offer for it.
export async function getOrderFor(deps: Pick<Deps, 'db'>, orderId: string, actor: UserActor): Promise<OrderRow> {
  const order = await findOrder(deps.db.orm, orderId);
  if (!order) throw notFound();
  const allowed =
    partyOf(order, actor) !== null || (actor.role === 'rider' && (await hasPendingOffer(deps.db.orm, order.id, actor.id)));
  if (!allowed) throw new AppError('FORBIDDEN', 'You are not a party to this order');
  return order;
}

export function transition(
  deps: Pick<Deps, 'db'>,
  orderId: string,
  target: OrderStatus,
  actor: UserActor,
  reason?: string,
): Promise<OrderRow> {
  return deps.db.tx(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (!order) throw notFound();
    const party = partyOf(order, actor);
    if (party === null) throw new AppError('FORBIDDEN', 'You are not a party to this order');
    if (target === order.status) return order;
    // legality before role, so an illegal jump is a 409 for every caller
    if (!canMove(order.status, target)) {
      throw new AppError('ILLEGAL_TRANSITION', `Cannot move an order from ${order.status} to ${target}`, [
        { from: order.status, to: target, allowed: TRANSITIONS[order.status] },
      ]);
    }
    if (!performers(order.status, target).includes(party)) {
      throw new AppError('FORBIDDEN', `A ${party} may not move this order to ${target}`);
    }
    return applyTransition(tx, order, target, actor, reason);
  });
}

// Caller holds the order row lock and has established that `target` is legal for `actor`.
// Lock order everywhere: order row -> offer row -> rider row.
export async function applyTransition(
  tx: Tx,
  order: OrderRow,
  target: EnteredStatus,
  actor: Actor,
  reason?: string,
): Promise<OrderRow> {
  if (target === 'ACCEPTED' && order.paymentStatus !== 'paid') {
    throw new AppError('PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds');
  }
  if (target === 'PICKED_UP' && order.riderId === null) {
    throw new AppError('NO_RIDER_ASSIGNED', 'No rider is assigned to this order yet');
  }

  const cancellation = target === 'CANCELLED' ? { reason: reason ?? null, by: actor.role } : undefined;
  const updated = await setOrderStatus(tx, order.id, target, cancellation);

  if (target === 'READY') await insertOutbox(tx, 'dispatch.requested', { order_id: order.id });
  if (target === 'CANCELLED') {
    for (const offer of await cancelPendingOffers(tx, order.id)) await releaseSlot(tx, offer.riderId);
  }
  const freedRider = target === 'DELIVERED' || target === 'CANCELLED' ? order.riderId : null;
  if (freedRider !== null) await finishActive(tx, freedRider);

  await insertOrderEvent(tx, {
    orderId: order.id,
    type: 'status',
    from: order.status,
    to: target,
    actor,
    meta: reason === undefined ? {} : { reason },
  });
  await insertOutbox(tx, 'order.event', { type: 'status', order_id: order.id });
  if (freedRider !== null) {
    // the rider's remaining orders now have a shorter route
    for (const otherId of await findOtherActiveOrderIds(tx, freedRider, order.id)) {
      await insertOutbox(tx, 'order.event', { type: 'route', order_id: otherId });
    }
  }
  return updated;
}
