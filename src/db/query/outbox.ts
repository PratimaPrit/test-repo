import { asc, count, inArray } from 'drizzle-orm';
import type { OutboxTopic } from '../../shared/enums.js';
import { markOutboxWrite, now, type Executor, type Tx } from '../client.js';
import { outbox, type OutboxMessage, type OutboxPayloads } from '../schema/index.js';

export async function insertOutbox<T extends OutboxTopic>(tx: Tx, topic: T, payload: OutboxPayloads[T], delayMs = 0): Promise<void> {
  await tx.insert(outbox).values({ topic, payload, delayMs, createdAt: now });
  markOutboxWrite(tx);
}

// Claims and removes the oldest rows. SKIP LOCKED lets several relays drain without blocking each other;
// the rows only disappear if the caller's transaction commits, i.e. after they were published.
export async function claimOutboxBatch(tx: Tx, limit: number): Promise<OutboxMessage[]> {
  const batch = tx
    .select({ id: outbox.id })
    .from(outbox)
    .orderBy(asc(outbox.id))
    .limit(limit)
    .for('update', { skipLocked: true });
  const rows = await tx.delete(outbox).where(inArray(outbox.id, batch)).returning();
  // each row was written by insertOutbox, which ties the payload type to its topic
  return (rows as OutboxMessage[]).sort((a, b) => a.id - b.id);
}

export async function countOutbox(ex: Executor): Promise<number> {
  const [row] = await ex.select({ n: count() }).from(outbox);
  return row.n;
}
