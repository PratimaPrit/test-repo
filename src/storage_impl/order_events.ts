import type { Transaction } from '../drizzle_models/lib.js';
import * as query from '../drizzle_models/query/order_events.js';
import { orderEventToStorageNew, type OrderEventNew } from '../domain_models/order_event.js';

export function insertOrderEvent(tx: Transaction, event: OrderEventNew): Promise<void> {
  return query.insertOrderEvent(tx, orderEventToStorageNew(event));
}
