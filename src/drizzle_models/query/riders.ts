import { and, count, eq, inArray, notExists, sql } from 'drizzle-orm';
import type { Connection, Transaction } from '../lib.js';
import { offers, riders, type RiderNew, type Rider } from '../schema/index.js';
import type { OrderId, RiderId } from '../../common_utils/id_type.js';

const INSERT_CHUNK = 1000;
const hasFreeSlot = sql`${riders.activeCount} + ${riders.reservedCount} < ${riders.capacity}`;

export async function insertRiders(conn: Connection, rows: readonly RiderNew[]): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await conn.insert(riders).values(rows.slice(i, i + INSERT_CHUNK));
  }
}

export async function findRider(conn: Connection, riderId: RiderId): Promise<Rider | undefined> {
  const [row] = await conn.select().from(riders).where(eq(riders.userId, riderId));
  return row;
}

// Riders among `riderIds` with a free slot who have not yet been offered this order in this dispatch round.
export function findEligibleRiders(
  conn: Connection,
  riderIds: readonly RiderId[],
  orderId: OrderId,
  round: number,
): Promise<Rider[]> {
  const alreadyOffered = conn
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.riderId, riders.userId), eq(offers.orderId, orderId), eq(offers.round, round)));
  return conn
    .select()
    .from(riders)
    .where(and(inArray(riders.userId, [...riderIds]), hasFreeSlot, notExists(alreadyOffered)));
}

export async function countRidersWithFreeSlot(conn: Connection, riderIds: readonly RiderId[]): Promise<number> {
  const [row] = await conn
    .select({ n: count() })
    .from(riders)
    .where(and(inArray(riders.userId, [...riderIds]), hasFreeSlot));
  return row.n;
}

// Reserve -> confirm or release. The WHERE clause makes the reservation atomic; the table CHECK backs it.
export async function reserveSlot(tx: Transaction, riderId: RiderId): Promise<boolean> {
  const reserved = await tx
    .update(riders)
    .set({ reservedCount: sql`${riders.reservedCount} + 1` })
    .where(and(eq(riders.userId, riderId), hasFreeSlot))
    .returning({ id: riders.userId });
  return reserved.length === 1;
}

export async function releaseSlot(tx: Transaction, riderId: RiderId): Promise<void> {
  await tx
    .update(riders)
    .set({ reservedCount: sql`${riders.reservedCount} - 1` })
    .where(eq(riders.userId, riderId));
}

export async function confirmSlot(tx: Transaction, riderId: RiderId): Promise<void> {
  await tx
    .update(riders)
    .set({ reservedCount: sql`${riders.reservedCount} - 1`, activeCount: sql`${riders.activeCount} + 1` })
    .where(eq(riders.userId, riderId));
}

export async function finishActive(tx: Transaction, riderId: RiderId): Promise<void> {
  await tx
    .update(riders)
    .set({ activeCount: sql`${riders.activeCount} - 1` })
    .where(eq(riders.userId, riderId));
}
