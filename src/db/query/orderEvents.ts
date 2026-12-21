import type { Actor } from '../../shared/actor.js';
import type { OrderEventType, OrderStatus } from '../../shared/enums.js';
import { now, type Tx } from '../client.js';
import { orderEvents } from '../schema/index.js';

export interface OrderEventInput {
  orderId: string;
  type: OrderEventType;
  actor: Actor;
  from?: OrderStatus;
  to?: OrderStatus;
  meta?: Record<string, unknown>;
}

export async function insertOrderEvent(tx: Tx, event: OrderEventInput): Promise<void> {
  await tx.insert(orderEvents).values({
    orderId: event.orderId,
    type: event.type,
    fromStatus: event.from ?? null,
    toStatus: event.to ?? null,
    actorId: event.actor.id,
    actorRole: event.actor.role,
    meta: event.meta ?? {},
    createdAt: now,
  });
}
