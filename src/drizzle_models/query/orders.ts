import { and, asc, between, count, desc, eq, gte, inArray, lt, ne, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { ActorRole, EnteredOrderStatus, OrderStatus } from '../../common_enums/enums.js';
import { now, nowPlusSeconds, type Connection, type Transaction } from '../lib.js';
import { offerPending, offers, orderActive, orders, orderWaiting, type OrderNew, type Order } from '../schema/index.js';
import type { BatchId, CustomerId, OrderId, RiderId } from '../../common_utils/id_type.js';

const ENTERED_AT = {
  ACCEPTED: 'acceptedAt',
  READY: 'readyAt',
  PICKED_UP: 'pickedUpAt',
  DELIVERED: 'deliveredAt',
  CANCELLED: 'cancelledAt',
} as const satisfies Record<EnteredOrderStatus, keyof Order>;

export interface Cancellation {
  reason: string | null;
  by: ActorRole;
  // the order was paid for, so its payment status moves to refund_due in the same statement
  refundDue: boolean;
}

export interface Box {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export async function insertOrder(
  tx: Transaction,
  order: OrderNew,
  promisedInSeconds: number,
): Promise<Order | undefined> {
  const [row] = await tx
    .insert(orders)
    .values({ ...order, promisedAt: nowPlusSeconds(promisedInSeconds), createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: [orders.customerId, orders.idempotencyKey] })
    .returning();
  return row;
}

export async function findOrder(conn: Connection, orderId: OrderId): Promise<Order | undefined> {
  const [row] = await conn.select().from(orders).where(eq(orders.id, orderId));
  return row;
}

export async function lockOrder(tx: Transaction, orderId: OrderId): Promise<Order | undefined> {
  const [row] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
  return row;
}

export async function findOrderByIdempotencyKey(
  conn: Connection,
  customerId: CustomerId,
  key: string,
): Promise<Order | undefined> {
  const [row] = await conn
    .select()
    .from(orders)
    .where(and(eq(orders.customerId, customerId), eq(orders.idempotencyKey, key)));
  return row;
}

export async function setOrderStatus(
  tx: Transaction,
  orderId: OrderId,
  status: EnteredOrderStatus,
  cancellation?: Cancellation,
): Promise<Order> {
  const [row] = await tx
    .update(orders)
    .set({
      status,
      [ENTERED_AT[status]]: now,
      updatedAt: now,
      ...(cancellation && { cancelReason: cancellation.reason, cancelledBy: cancellation.by }),
      ...(cancellation?.refundDue && { paymentStatus: 'refund_due' as const }),
    })
    .where(eq(orders.id, orderId))
    .returning();
  return row;
}

export async function markOrderPaid(tx: Transaction, orderId: OrderId): Promise<Order> {
  const [row] = await tx
    .update(orders)
    .set({ paymentStatus: 'paid', paidAt: now, updatedAt: now })
    .where(eq(orders.id, orderId))
    .returning();
  return row;
}

// Money arrived for an order that will not be fulfilled. paid_at keeps the first time money was received.
export async function markOrderRefundDue(tx: Transaction, orderId: OrderId): Promise<void> {
  await tx
    .update(orders)
    .set({ paymentStatus: 'refund_due', paidAt: sql`coalesce(${orders.paidAt}, now())`, updatedAt: now })
    .where(eq(orders.id, orderId));
}

export async function markOrderPaymentFailed(tx: Transaction, orderId: OrderId): Promise<void> {
  await tx
    .update(orders)
    .set({ paymentStatus: 'failed', updatedAt: now })
    .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, 'pending')));
}

export async function assignRider(tx: Transaction, orderId: OrderId, riderId: RiderId): Promise<Order> {
  const [row] = await tx
    .update(orders)
    .set({ riderId, assignedAt: now, updatedAt: now })
    .where(eq(orders.id, orderId))
    .returning();
  return row;
}

export async function setBatch(tx: Transaction, orderIds: readonly OrderId[], batchId: BatchId): Promise<void> {
  await tx
    .update(orders)
    .set({ batchId, updatedAt: now })
    .where(inArray(orders.id, [...orderIds]));
}

export async function recordSurge(conn: Connection, orderId: OrderId, ratio: number): Promise<void> {
  await conn.update(orders).set({ surgeRatio: ratio }).where(eq(orders.id, orderId));
}

export async function advanceDispatchRound(conn: Connection, orderId: OrderId, fromRound: number): Promise<void> {
  await conn
    .update(orders)
    .set({ dispatchRound: fromRound + 1 })
    .where(and(eq(orders.id, orderId), eq(orders.dispatchRound, fromRound)));
}

export function findActiveOrdersOfRiders(conn: Connection, riderIds: readonly RiderId[]): Promise<Order[]> {
  return conn
    .select()
    .from(orders)
    .where(and(inArray(orders.riderId, [...riderIds]), orderActive))
    .orderBy(asc(orders.assignedAt));
}

export const findActiveOrdersOfRider = (conn: Connection, riderId: RiderId) =>
  findActiveOrdersOfRiders(conn, [riderId]);

export async function findOtherActiveOrderIds(
  conn: Connection,
  riderId: RiderId,
  exceptOrderId: OrderId,
): Promise<OrderId[]> {
  const rows = await conn
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.riderId, riderId), orderActive, ne(orders.id, exceptOrderId)));
  return rows.map((row) => row.id);
}

// Orders that need a dispatch attempt, oldest first: ready, unassigned and with no offer currently out.
export async function findUndispatchedOrderIds(conn: Connection, limit: number): Promise<OrderId[]> {
  const offerOut = conn
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.orderId, orders.id), offerPending));
  const rows = await conn
    .select({ id: orders.id })
    .from(orders)
    .where(and(orderWaiting, notExists(offerOut)))
    .orderBy(asc(orders.readyAt))
    .limit(limit);
  return rows.map((row) => row.id);
}

export async function countWaitingOrders(conn: Connection, box?: Box): Promise<number> {
  const inBox =
    box && and(between(orders.pickupLat, box.minLat, box.maxLat), between(orders.pickupLng, box.minLng, box.maxLng));
  const [row] = await conn.select({ n: count() }).from(orders).where(and(orderWaiting, inBox));
  return row.n;
}

export function findRecentOrdersOfCustomer(conn: Connection, customerId: CustomerId, limit: number): Promise<Order[]> {
  return conn
    .select()
    .from(orders)
    .where(eq(orders.customerId, customerId))
    .orderBy(desc(orders.createdAt))
    .limit(limit);
}

// Its creation time is read back in SQL, so the comparison keeps the column's full precision.
function createdBefore(conn: Connection, orderId: OrderId) {
  const previous = alias(orders, 'previous');
  const createdAt = conn.select({ createdAt: previous.createdAt }).from(previous).where(eq(previous.id, orderId));
  return or(lt(orders.createdAt, createdAt), and(eq(orders.createdAt, createdAt), lt(orders.id, orderId)));
}

// Newest first, one page at a time: `after` is the last order of the previous page.
export function findOrdersCreatedSince(
  conn: Connection,
  sinceHours: number,
  limit: number,
  after?: OrderId,
): Promise<Order[]> {
  return conn
    .select()
    .from(orders)
    .where(
      and(
        gte(orders.createdAt, sql`now() - make_interval(hours => ${sinceHours}::int)`),
        after && createdBefore(conn, after),
      ),
    )
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(limit);
}

// The columns that change whenever an order moves on, for comparing against a copy held in memory.
export interface OrderVersion {
  id: OrderId;
  status: OrderStatus;
  riderId: RiderId | null;
  updatedAt: Date;
}

export function findOrderVersions(conn: Connection, orderIds: readonly OrderId[]): Promise<OrderVersion[]> {
  return conn
    .select({ id: orders.id, status: orders.status, riderId: orders.riderId, updatedAt: orders.updatedAt })
    .from(orders)
    .where(inArray(orders.id, [...orderIds]));
}

export function countOrdersByStatus(conn: Connection): Promise<{ status: OrderStatus; n: number }[]> {
  return conn.select({ status: orders.status, n: count() }).from(orders).groupBy(orders.status);
}

export interface Percentiles {
  p50: number | null;
  p95: number | null;
}

export async function dispatchLatencyLastHour(conn: Connection): Promise<Percentiles> {
  const latencyMs = sql`extract(epoch from ${orders.assignedAt} - ${orders.readyAt}) * 1000`;
  const [row] = await conn
    .select({
      p50: sql<number | null>`percentile_cont(0.5) within group (order by ${latencyMs})`,
      p95: sql<number | null>`percentile_cont(0.95) within group (order by ${latencyMs})`,
    })
    .from(orders)
    .where(gte(orders.assignedAt, sql`now() - interval '1 hour'`));
  return row;
}
