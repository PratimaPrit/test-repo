import { createHash } from 'node:crypto';
import type { OrderCreateRequest } from '../../api_models/orders.js';
import { isInTerminalState, type EnteredOrderStatus, type OrderStatus } from '../../common_enums/enums.js';
import { travelSeconds, type Point } from '../../common_utils/geo.js';
import type { RiderPosition } from '../../storage_impl/redis/rider_locations.js';
import type { Actor, UserActor } from '../../domain_models/actor.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import type { Order } from '../../domain_models/order.js';
import type { Transaction } from '../../storage_impl/database/store.js';
import { cancelPendingOffers, hasPendingOffer } from '../../storage_impl/offers.js';
import { insertOrderEvent } from '../../storage_impl/order_events.js';
import {
  findActiveOrdersOfRider,
  findOrder,
  findOrderByIdempotencyKey,
  findOtherActiveOrderIds,
  insertOrder,
  lockOrder,
  setOrderStatus,
} from '../../storage_impl/orders.js';
import { insertOutbox } from '../../storage_impl/outbox.js';
import { finishActive, releaseSlot } from '../../storage_impl/riders.js';
import { findUser } from '../../storage_impl/users.js';
import type { AppState } from '../routes/app.js';
import { canMove, partyOf, performers, TRANSITIONS } from './orders/state_machine.js';
import { estimate } from './tracking/eta.js';
import { generateId, type OrderId, type RiderId, type UserId } from '../../common_utils/id_type.js';

// prep + pickup dwell + travel + slack: what the customer is promised at checkout
const PROMISE_BASE_S = 900 + 120 + 300;

const notFound = () => new ApiErrorResponse('ORDER_NOT_FOUND', 'Order not found', []);

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  } else if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  } else {
    return JSON.stringify(value);
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

type ItemRequest = NonNullable<OrderCreateRequest['items']>[number];
type PricedItem = ItemRequest & { quantity: number; price: number };
const isPriced = (item: ItemRequest): item is PricedItem => item.quantity !== undefined && item.price !== undefined;

// Nothing is filled in: the total is the item sum when every item carries a quantity and a price, else the body total.
function orderTotal(body: OrderCreateRequest): number {
  const items = body.items;
  if (items !== undefined && items.length > 0 && items.every(isPriced)) {
    return round2(items.reduce((sum, item) => sum + item.price * item.quantity, 0));
  } else if (body.total !== undefined) {
    return round2(body.total);
  } else {
    throw new ApiErrorResponse('VALIDATION_ERROR', 'Send a total, or items that each have a quantity and a price', [
      { path: 'body', message: 'total, or items with quantity and price, is required' },
    ]);
  }
}

export interface CreatedOrder {
  order: Order;
  replayed: boolean;
}

export interface OrderView {
  order: Order;
  etaSeconds: number | null;
}

export async function createOrder(
  state: Pick<AppState, 'store'>,
  customer: UserActor<'customer'>,
  idempotencyKey: string,
  body: OrderCreateRequest,
): Promise<CreatedOrder> {
  const total = orderTotal(body);
  const items = body.items ?? null;
  const { conn } = state.store;
  const restaurant = await findUser(conn, body.restaurant_id);
  if (restaurant?.role !== 'restaurant' || restaurant.location === null) {
    throw new ApiErrorResponse('NOT_FOUND', 'Restaurant not found', []);
  }
  const pickup = restaurant.location;
  const dropoff = body.dropoff ?? (await storedLocation(state, customer.id));
  const requestHash = createHash('sha256')
    .update(canonical({ restaurant_id: body.restaurant_id, items, total, dropoff: body.dropoff ?? null }))
    .digest('hex');

  const inserted = await state.store.transaction(async (tx) => {
    const order = await insertOrder(tx, {
      id: generateId('order'),
      customerId: customer.id,
      // the lookup above proved this id names a restaurant
      restaurantId: body.restaurant_id,
      items,
      total,
      pickup,
      dropoff,
      idempotencyKey,
      requestHash,
      promisedInSeconds: PROMISE_BASE_S + travelSeconds(pickup, dropoff),
    });
    if (order) {
      await insertOrderEvent(tx, { orderId: order.id, type: 'status', to: 'PLACED', actor: customer });
      await insertOutbox(tx, 'order.event', { type: 'status', order_id: order.id }, 0);
    }
    return order;
  });
  if (inserted) {
    return { order: inserted, replayed: false };
  } else {
    // ON CONFLICT DO NOTHING waited for the concurrent insert to commit, so the winner's row is visible now
    const existing = await findOrderByIdempotencyKey(conn, customer.id, idempotencyKey);
    if (existing?.requestHash !== requestHash) {
      throw new ApiErrorResponse(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different request',
        [],
      );
    }
    return { order: existing, replayed: true };
  }
}

async function storedLocation(state: Pick<AppState, 'store'>, userId: UserId): Promise<Point> {
  const user = await findUser(state.store.conn, userId);
  if (!user?.location) {
    throw new ApiErrorResponse('VALIDATION_ERROR', 'A dropoff location is required', [
      { path: 'body/dropoff', message: 'is required' },
    ]);
  }
  return user.location;
}

export interface TrackingContext {
  riderPos: RiderPosition | null;
  siblings: Order[];
}

export async function trackingContext(
  state: Pick<AppState, 'store' | 'locations'>,
  order: Order,
): Promise<TrackingContext> {
  if (order.riderId === null || isInTerminalState(order.status)) {
    return { riderPos: null, siblings: [] };
  } else {
    const [riderPos, active] = await Promise.all([
      state.locations.position(order.riderId),
      findActiveOrdersOfRider(state.store.conn, order.riderId),
    ]);
    return { riderPos, siblings: active.filter((other) => other.id !== order.id) };
  }
}

export async function viewOf(state: Pick<AppState, 'store' | 'locations'>, order: Order): Promise<OrderView> {
  const { riderPos, siblings } = await trackingContext(state, order);
  return { order, etaSeconds: estimate(order, riderPos, siblings, Date.now()) };
}

// Readable by the order's parties and by a rider currently holding an offer for it. To anyone else the
// order does not exist: the same 404 as a wrong id, so ids cannot be probed.
export async function getOrderFor(state: Pick<AppState, 'store'>, orderId: OrderId, actor: UserActor): Promise<Order> {
  const order = await findOrder(state.store.conn, orderId);
  if (!order) throw notFound();
  const allowed =
    partyOf(order, actor) !== null ||
    (actor.role === 'rider' && (await hasPendingOffer(state.store.conn, order.id, actor.id)));
  if (!allowed) throw notFound();
  return order;
}

export function transition(
  state: Pick<AppState, 'store'>,
  orderId: OrderId,
  target: OrderStatus,
  actor: UserActor,
  reason?: string,
): Promise<Order> {
  return state.store.transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (!order) throw notFound();
    const party = partyOf(order, actor);
    if (party === null) throw notFound();
    // Repeating the current status is a safe retry only while the order is still moving:
    // a finished order cannot be delivered or cancelled "again".
    const repeat = target === order.status;
    const legal = repeat ? !isInTerminalState(order.status) : canMove(order.status, target);
    // legality before role, so an illegal jump is a 409 for every caller
    if (target === 'PLACED' || !legal) {
      throw new ApiErrorResponse('ILLEGAL_TRANSITION', `Cannot move an order from ${order.status} to ${target}`, [
        { from: order.status, to: target, allowed: TRANSITIONS[order.status] },
      ]);
    }
    // a repeat is held to the same role rule, so nobody is told a move they may not make succeeded
    if (!performers(order.status, target).includes(party)) {
      throw new ApiErrorResponse('FORBIDDEN', `A ${party} may not move this order to ${target}`, []);
    }
    return repeat ? order : applyTransition(tx, order, target, actor, reason);
  });
}

// getOrderFor's rule, re-applied to a stream that is already open. Only a rider's access can lapse while they
// watch: the order goes to another rider, or the offer that let them in is resolved.
export async function mayKeepTracking(
  state: Pick<AppState, 'store'>,
  actor: UserActor,
  orderId: OrderId,
  assignedTo: RiderId | null,
): Promise<boolean> {
  return (
    actor.role !== 'rider' ||
    assignedTo === actor.id ||
    (assignedTo === null && hasPendingOffer(state.store.conn, orderId, actor.id))
  );
}

// Caller holds the order row lock and has established that `target` is legal for `actor`.
// Lock order everywhere: order row -> offer row -> rider row.
export async function applyTransition(
  tx: Transaction,
  order: Order,
  target: EnteredOrderStatus,
  actor: Actor,
  reason?: string,
): Promise<Order> {
  if (target === 'ACCEPTED' && order.paymentStatus !== 'paid') {
    throw new ApiErrorResponse('PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds', []);
  }
  if (target === 'PICKED_UP' && order.riderId === null) {
    throw new ApiErrorResponse('NO_RIDER_ASSIGNED', 'No rider is assigned to this order yet', []);
  }

  // cancelling an order that was paid for leaves money to give back
  const cancellation =
    target === 'CANCELLED'
      ? { reason: reason ?? null, by: actor.role, refundDue: order.paymentStatus === 'paid' }
      : undefined;
  const updated = await setOrderStatus(tx, order.id, target, cancellation);

  if (target === 'READY') await insertOutbox(tx, 'dispatch.requested', { order_id: order.id }, 0);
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
    meta: reason === undefined ? undefined : { reason },
  });
  await insertOutbox(tx, 'order.event', { type: 'status', order_id: order.id }, 0);
  if (freedRider !== null) {
    // the rider's remaining orders now have a shorter route
    for (const otherId of await findOtherActiveOrderIds(tx, freedRider, order.id)) {
      await insertOutbox(tx, 'order.event', { type: 'route', order_id: otherId }, 0);
    }
  }
  return updated;
}
