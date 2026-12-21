import { jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { instant, money } from './columns.js';

export const paymentEvents = pgTable('payment_events', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  orderId: uuid('order_id'),
  amount: money('amount'),
  payload: jsonb('payload').$type<unknown>().notNull(),
  receivedAt: instant('received_at').notNull(),
});

export type PaymentEventNew = Omit<typeof paymentEvents.$inferInsert, 'receivedAt'>;
