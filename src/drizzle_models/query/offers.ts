import { and, asc, count, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { OfferStatus } from '../../common_enums/enums.js';
import { now, nowPlusSeconds, type Connection, type Transaction } from '../lib.js';
import { offerPending, offers, orders, type OfferNew, type Offer, type Order } from '../schema/index.js';
import type { OfferId, OrderId, RiderId } from '../../common_utils/id_type.js';

const isDue = sql<boolean>`${offers.expiresAt} <= now()`;

export interface LockedOffer extends Offer {
  // evaluated on the database clock in the same statement that takes the lock
  due: boolean;
}

export async function insertOffer(tx: Transaction, offer: OfferNew, ttlMs: number): Promise<Offer> {
  const [row] = await tx
    .insert(offers)
    .values({ ...offer, status: 'PENDING', createdAt: now, expiresAt: nowPlusSeconds(ttlMs / 1000) })
    .returning();
  return row;
}

export async function findOffer(conn: Connection, offerId: OfferId): Promise<Offer | undefined> {
  const [row] = await conn.select().from(offers).where(eq(offers.id, offerId));
  return row;
}

export async function lockOffer(tx: Transaction, offerId: OfferId): Promise<LockedOffer> {
  const [row] = await tx
    .select({ ...getTableColumns(offers), due: isDue })
    .from(offers)
    .where(eq(offers.id, offerId))
    .for('update');
  return row;
}

export async function hasPendingOffer(conn: Connection, orderId: OrderId, riderId?: RiderId): Promise<boolean> {
  const rows = await conn
    .select({ id: offers.id })
    .from(offers)
    .where(
      and(eq(offers.orderId, orderId), offerPending, riderId === undefined ? undefined : eq(offers.riderId, riderId)),
    )
    .limit(1);
  return rows.length > 0;
}

export async function roundHasOffers(conn: Connection, orderId: OrderId, round: number): Promise<boolean> {
  const rows = await conn
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.orderId, orderId), eq(offers.round, round)))
    .limit(1);
  return rows.length > 0;
}

export async function resolveOffer(
  tx: Transaction,
  offerId: OfferId,
  status: Exclude<OfferStatus, 'PENDING'>,
): Promise<void> {
  await tx.update(offers).set({ status, respondedAt: now }).where(eq(offers.id, offerId));
}

// 'due' expires only what the database clock says has lapsed; 'force' is for a rider that went offline.
export async function expirePendingOffer(
  tx: Transaction,
  offerId: OfferId,
  mode: 'due' | 'force',
): Promise<Offer | undefined> {
  const [row] = await tx
    .update(offers)
    .set({ status: 'EXPIRED', respondedAt: now })
    .where(and(eq(offers.id, offerId), offerPending, mode === 'due' ? isDue : undefined))
    .returning();
  return row;
}

export function cancelPendingOffers(tx: Transaction, orderId: OrderId): Promise<Offer[]> {
  return tx
    .update(offers)
    .set({ status: 'CANCELLED', respondedAt: now })
    .where(and(eq(offers.orderId, orderId), offerPending))
    .returning();
}

export type OfferRef = Pick<Offer, 'id' | 'orderId'>;

export function findDuePendingOffers(conn: Connection, limit: number): Promise<OfferRef[]> {
  return conn
    .select({ id: offers.id, orderId: offers.orderId })
    .from(offers)
    .where(and(offerPending, isDue))
    .limit(limit);
}

export function findPendingOffersOfRider(conn: Connection, riderId: RiderId): Promise<OfferRef[]> {
  return conn
    .select({ id: offers.id, orderId: offers.orderId })
    .from(offers)
    .where(and(eq(offers.riderId, riderId), offerPending));
}

export function findOpenOffersOfRider(conn: Connection, riderId: RiderId): Promise<{ offer: Offer; order: Order }[]> {
  return conn
    .select({ offer: offers, order: orders })
    .from(offers)
    .innerJoin(orders, eq(orders.id, offers.orderId))
    .where(and(eq(offers.riderId, riderId), offerPending, sql`${offers.expiresAt} > now()`))
    .orderBy(asc(offers.createdAt));
}

export async function countPendingOffersOfRider(conn: Connection, riderId: RiderId): Promise<number> {
  const [row] = await conn
    .select({ n: count() })
    .from(offers)
    .where(and(eq(offers.riderId, riderId), offerPending));
  return row.n;
}

export async function countExpiredOffers(
  conn: Connection,
  orderIds: readonly OrderId[],
): Promise<Map<OrderId, number>> {
  const rows =
    orderIds.length === 0
      ? []
      : await conn
          .select({ orderId: offers.orderId, n: count() })
          .from(offers)
          .where(and(inArray(offers.orderId, [...orderIds]), eq(offers.status, 'EXPIRED')))
          .groupBy(offers.orderId);
  return new Map(rows.map((row) => [row.orderId, row.n]));
}
