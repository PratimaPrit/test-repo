import { now, type Transaction } from '../lib.js';
import { orderEvents, type OrderEventNew } from '../schema/index.js';

export async function insertOrderEvent(tx: Transaction, event: OrderEventNew): Promise<void> {
  await tx.insert(orderEvents).values({ ...event, createdAt: now });
}
