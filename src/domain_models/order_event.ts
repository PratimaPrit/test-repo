import type { OrderEventType, OrderStatus } from '../common_enums/enums.js';
import type * as storage from '../drizzle_models/schema/order_events.js';
import type { Actor } from './actor.js';

// One audit-trail entry: who did what to an order.
export interface OrderEventNew {
  orderId: string;
  type: OrderEventType;
  actor: Actor;
  from?: OrderStatus;
  to?: OrderStatus;
  meta?: Record<string, unknown>;
}

export function orderEventToStorageNew(event: OrderEventNew): storage.OrderEventNew {
  return {
    orderId: event.orderId,
    type: event.type,
    fromStatus: event.from ?? null,
    toStatus: event.to ?? null,
    actorId: event.actor.id,
    actorRole: event.actor.role,
    meta: event.meta ?? {},
  };
}
