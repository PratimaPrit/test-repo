import { bigint, index, jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import type { ActorRole, OrderEventType, OrderStatus, Role } from '../../common_enums/enums.js';
import { idOf, instant } from './columns.js';
import { orders } from './orders.js';

export const orderEvents = pgTable(
  'order_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    orderId: idOf<'order'>('order_id')
      .notNull()
      .references(() => orders.id),
    type: text('type').$type<OrderEventType>().notNull(),
    fromStatus: text('from_status').$type<OrderStatus>(),
    toStatus: text('to_status').$type<OrderStatus>(),
    actorId: idOf<Role>('actor_id'),
    actorRole: text('actor_role').$type<ActorRole>().notNull(),
    meta: jsonb('meta').$type<Record<string, unknown>>().notNull(),
    createdAt: instant('created_at').notNull(),
  },
  (t) => [index('order_events_order').on(t.orderId, t.id)],
);

export type OrderEvent = typeof orderEvents.$inferSelect;
export type OrderEventNew = Omit<typeof orderEvents.$inferInsert, 'id' | 'createdAt'>;
