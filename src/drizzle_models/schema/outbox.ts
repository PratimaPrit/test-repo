import { bigint, integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import type { OutboxTopic } from '../../common_enums/enums.js';
import type { OutboxPayloads } from '../../common_types/outbox.js';
import { instant } from './columns.js';

export const outbox = pgTable('outbox', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  topic: text('topic').$type<OutboxTopic>().notNull(),
  payload: jsonb('payload').$type<OutboxPayloads[OutboxTopic]>().notNull(),
  delayMs: integer('delay_ms').notNull(),
  createdAt: instant('created_at').notNull(),
});

export type OutboxEntry = typeof outbox.$inferSelect;
export type OutboxEntryNew = Omit<typeof outbox.$inferInsert, 'id' | 'createdAt'>;
