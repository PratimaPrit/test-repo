import type { OutboxTopic } from '../common_enums/enums.js';
import type { Transaction } from '../drizzle_models/lib.js';
import * as query from '../drizzle_models/query/outbox.js';
import type { OutboxMessage, OutboxPayloads } from '../domain_models/outbox.js';
import { markOutboxWrite } from './database/store.js';

// The only way a job or event may leave a transaction: it commits or rolls back with the state change.
export async function insertOutbox<T extends OutboxTopic>(
  tx: Transaction,
  topic: T,
  payload: OutboxPayloads[T],
  delayMs: number,
): Promise<void> {
  await query.insertOutbox(tx, { topic, payload, delayMs });
  markOutboxWrite(tx);
}

export async function claimOutboxBatch(tx: Transaction, limit: number): Promise<OutboxMessage[]> {
  // every row was written by insertOutbox above, which ties the payload type to its topic
  return (await query.claimOutboxBatch(tx, limit)) as OutboxMessage[];
}

export { countOutbox } from '../drizzle_models/query/outbox.js';
