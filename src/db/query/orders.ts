import { and, asc, between, count, desc, eq, gte, inArray, ne, notExists, sql } from 'drizzle-orm';
import type { ActorRole, OrderStatus } from '../../shared/enums.js';
import { now, nowPlusSeconds, type Executor, type Tx } from '../client.js';
import { offerPending, offers, orderActive, orders, orderWaiting, type NewOrder, type OrderRow } from '../schema/index.js';

export type EnteredStatus = Exclude<OrderStatus, 'PLACED'>;

const ENTERED_AT = {
  ACCEPTED: 'acceptedAt',
  READY: 'readyAt',
  PICKED_UP: 'pickedUpAt',
  DELIVERED: 'deliveredAt',
  CANCELLED: 'cancelledAt',
} as const satisfies Record<EnteredStatus, keyof OrderRow>;

export interface Cancellation {
  reason: string | null;
  by: ActorRole;
}

export interface Box {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export async function insertOrder(tx: Tx, order: NewOrder, promisedInSeconds: number): Promise<OrderRow | undefined> {
  const [row] = await tx
    .insert(orders)
    .values({ ...order, promisedAt: nowPlusSeconds(promisedInSeconds), createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: [orders.customerId, orders.idempotencyKey] })
    .returning();
  return row;
}

export async function findOrder(ex: Executor, orderId: string): Promise<OrderRow | undefined> {
  const [row] = await ex.select().from(orders).where(eq(orders.id, orderId));
  return row;
}

export async function lockOrder(tx: Tx, orderId: string): Promise<OrderRow | undefined> {
  const [row] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
  return row;
}

export async function findOrderByIdempotencyKey(ex: Executor, customerId: string, key: string): Promise<OrderRow | undefined> {
  const [row] = await ex
    .select()
    .from(orders)
    .where(and(eq(orders.customerId, customerId), eq(orders.idempotencyKey, key)));
  return row;
}

export async function setOrderStatus(tx: Tx, orderId: string, status: EnteredStatus, cancellation?: Cancellation): Promise<OrderRow> {
  const [row] = await tx
    .update(orders)
    .set({
      status,
      [ENTERED_AT[status]]: now,
      updatedAt: now,
      ...(cancellation && { cancelReason: cancellation.reason, cancelledBy: cancellation.by }),
    })
    .where(eq(orders.id, orderId))
    .returning();
  return row;
}

export async function markOrderPaid(tx: Tx, orderId: string): Promise<OrderRow> {
  const [row] = await tx
    .update(orders)
    .set({ paymentStatus: 'paid', paidAt: now, updatedAt: now })
    .where(eq(orders.id, orderId))
    .returning();
  return row;
}

export async function markOrderPaymentFailed(tx: Tx, orderId: string): Promise<void> {
  await tx
    .update(orders)
    .set({ paymentStatus: 'failed', updatedAt: now })
    .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, 'pending')));
}

export async function assignRider(tx: Tx, orderId: string, riderId: string): Promise<OrderRow> {
  const [row] = await tx
    .update(orders)
    .set({ riderId, assignedAt: now, updatedAt: now })
    .where(eq(orders.id, orderId))
    .returning();
  return row;
}

export async function setBatch(tx: Tx, orderIds: readonly string[], batchId: string): Promise<void> {
  await tx
    .update(orders)
    .set({ batchId, updatedAt: now })
    .where(inArray(orders.id, [...orderIds]));
}

export async function recordSurge(ex: Executor, orderId: string, ratio: number): Promise<void> {
  await ex.update(orders).set({ surgeRatio: ratio }).where(eq(orders.id, orderId));
}

export async function advanceDispatchRound(ex: Executor, orderId: string, fromRound: number): Promise<void> {
  await ex
    .update(orders)
    .set({ dispatchRound: fromRound + 1 })
    .where(and(eq(orders.id, orderId), eq(orders.dispatchRound, fromRound)));
}

export function findActiveOrdersOfRiders(ex: Executor, riderIds: readonly string[]): Promise<OrderRow[]> {
  return ex
    .select()
    .from(orders)
    .where(and(inArray(orders.riderId, [...riderIds]), orderActive))
    .orderBy(asc(orders.assignedAt));
}

export const findActiveOrdersOfRider = (ex: Executor, riderId: string) => findActiveOrdersOfRiders(ex, [riderId]);

export async function findOtherActiveOrderIds(ex: Executor, riderId: string, exceptOrderId: string): Promise<string[]> {
  const rows = await ex
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.riderId, riderId), orderActive, ne(orders.id, exceptOrderId)));
  return rows.map((row) => row.id);
}

// Orders that need a dispatch attempt, oldest first: ready, unassigned and with no offer currently out.
export async function findUndispatchedOrderIds(ex: Executor, limit: number): Promise<string[]> {
  const offerOut = ex
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.orderId, orders.id), offerPending));
  const rows = await ex
    .select({ id: orders.id })
    .from(orders)
    .where(and(orderWaiting, notExists(offerOut)))
    .orderBy(asc(orders.readyAt))
    .limit(limit);
  return rows.map((row) => row.id);
}

export async function countWaitingOrders(ex: Executor, box?: Box): Promise<number> {
  const inBox =
    box && and(between(orders.pickupLat, box.minLat, box.maxLat), between(orders.pickupLng, box.minLng, box.maxLng));
  const [row] = await ex
    .select({ n: count() })
    .from(orders)
    .where(and(orderWaiting, inBox));
  return row.n;
}

export function findRecentOrdersOfCustomer(ex: Executor, customerId: string, limit: number): Promise<OrderRow[]> {
  return ex
    .select()
    .from(orders)
    .where(eq(orders.customerId, customerId))
    .orderBy(desc(orders.createdAt))
    .limit(limit);
}

export function findOrdersCreatedSince(ex: Executor, sinceHours: number, limit: number): Promise<OrderRow[]> {
  return ex
    .select()
    .from(orders)
    .where(gte(orders.createdAt, sql`now() - make_interval(hours => ${sinceHours}::int)`))
    .orderBy(desc(orders.createdAt))
    .limit(limit);
}

export function countOrdersByStatus(ex: Executor): Promise<{ status: OrderStatus; n: number }[]> {
  return ex.select({ status: orders.status, n: count() }).from(orders).groupBy(orders.status);
}

export interface Percentiles {
  p50: number | null;
  p95: number | null;
}

export async function dispatchLatencyLastHour(ex: Executor): Promise<Percentiles> {
  const latencyMs = sql`extract(epoch from ${orders.assignedAt} - ${orders.readyAt}) * 1000`;
  const [row] = await ex
    .select({
      p50: sql<number | null>`percentile_cont(0.5) within group (order by ${latencyMs})`,
      p95: sql<number | null>`percentile_cont(0.95) within group (order by ${latencyMs})`,
    })
    .from(orders)
    .where(gte(orders.assignedAt, sql`now() - interval '1 hour'`));
  return row;
}
