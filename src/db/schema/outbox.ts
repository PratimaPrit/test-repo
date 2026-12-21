import { bigint, integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import type { OutboxTopic, TrackSignal } from '../../shared/enums.js';
import { instant } from './columns.js';

export interface OutboxPayloads {
  'dispatch.requested': { order_id: string };
  'offer.expire': { offer_id: string; order_id: string };
  'order.event': { type: TrackSignal; order_id: string };
}

export type OutboxMessage = {
  [T in OutboxTopic]: { id: number; topic: T; payload: OutboxPayloads[T]; delayMs: number };
}[OutboxTopic];

export const outbox = pgTable('outbox', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  topic: text('topic').$type<OutboxTopic>().notNull(),
  payload: jsonb('payload').$type<OutboxPayloads[OutboxTopic]>().notNull(),
  delayMs: integer('delay_ms').notNull(),
  createdAt: instant('created_at').notNull(),
});
