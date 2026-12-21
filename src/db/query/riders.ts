import { and, count, eq, inArray, notExists, sql } from 'drizzle-orm';
import type { Executor, Tx } from '../client.js';
import { offers, riders, type NewRider, type RiderRow } from '../schema/index.js';

const INSERT_CHUNK = 1000;
const hasFreeSlot = sql`${riders.activeCount} + ${riders.reservedCount} < ${riders.capacity}`;

export async function insertRiders(ex: Executor, rows: readonly NewRider[]): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await ex.insert(riders).values(rows.slice(i, i + INSERT_CHUNK));
  }
}

export async function findRider(ex: Executor, riderId: string): Promise<RiderRow | undefined> {
  const [row] = await ex.select().from(riders).where(eq(riders.userId, riderId));
  return row;
}

// Riders among `riderIds` with a free slot who have not yet been offered this order in this dispatch round.
export function findEligibleRiders(
  ex: Executor,
  riderIds: readonly string[],
  orderId: string,
  round: number,
): Promise<RiderRow[]> {
  const alreadyOffered = ex
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.riderId, riders.userId), eq(offers.orderId, orderId), eq(offers.round, round)));
  return ex
    .select()
    .from(riders)
    .where(and(inArray(riders.userId, [...riderIds]), hasFreeSlot, notExists(alreadyOffered)));
}

export async function countRidersWithFreeSlot(ex: Executor, riderIds: readonly string[]): Promise<number> {
  const [row] = await ex
    .select({ n: count() })
    .from(riders)
    .where(and(inArray(riders.userId, [...riderIds]), hasFreeSlot));
  return row.n;
}

// Reserve -> confirm or release. The WHERE clause makes the reservation atomic; the table CHECK backs it.
export async function reserveSlot(tx: Tx, riderId: string): Promise<boolean> {
  const reserved = await tx
    .update(riders)
    .set({ reservedCount: sql`${riders.reservedCount} + 1` })
    .where(and(eq(riders.userId, riderId), hasFreeSlot))
    .returning({ id: riders.userId });
  return reserved.length === 1;
}

export async function releaseSlot(tx: Tx, riderId: string): Promise<void> {
  await tx
    .update(riders)
    .set({ reservedCount: sql`${riders.reservedCount} - 1` })
    .where(eq(riders.userId, riderId));
}

export async function confirmSlot(tx: Tx, riderId: string): Promise<void> {
  await tx
    .update(riders)
    .set({ reservedCount: sql`${riders.reservedCount} - 1`, activeCount: sql`${riders.activeCount} + 1` })
    .where(eq(riders.userId, riderId));
}

export async function finishActive(tx: Tx, riderId: string): Promise<void> {
  await tx
    .update(riders)
    .set({ activeCount: sql`${riders.activeCount} - 1` })
    .where(eq(riders.userId, riderId));
}
