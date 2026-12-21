import { asc, count, inArray } from 'drizzle-orm';
import { now, type Connection, type Transaction } from '../lib.js';
import { outbox, type OutboxEntry, type OutboxEntryNew } from '../schema/index.js';

export async function insertOutbox(tx: Transaction, entry: OutboxEntryNew): Promise<void> {
  await tx.insert(outbox).values({ ...entry, createdAt: now });
}

// Claims and removes the oldest rows, returned in insertion order. SKIP LOCKED lets several relays drain
// without blocking each other; the rows only disappear if the caller's transaction commits.
export async function claimOutboxBatch(tx: Transaction, limit: number): Promise<OutboxEntry[]> {
  const batch = tx
    .select({ id: outbox.id })
    .from(outbox)
    .orderBy(asc(outbox.id))
    .limit(limit)
    .for('update', { skipLocked: true });
  const rows = await tx.delete(outbox).where(inArray(outbox.id, batch)).returning();
  return rows.sort((a, b) => a.id - b.id);
}

export async function countOutbox(conn: Connection): Promise<number> {
  const [row] = await conn.select({ n: count() }).from(outbox);
  return row.n;
}
