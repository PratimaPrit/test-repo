import { sql } from 'drizzle-orm';
import { check, integer, pgTable } from 'drizzle-orm/pg-core';
import { idOf } from './columns.js';
import { users } from './users.js';

export const riders = pgTable(
  'riders',
  {
    userId: idOf<'rider'>('user_id')
      .primaryKey()
      .references(() => users.id),
    capacity: integer('capacity').notNull(),
    activeCount: integer('active_count').notNull(),
    reservedCount: integer('reserved_count').notNull(),
  },
  (t) => [
    // the database-level guarantee that a rider is never over capacity, whatever the application does
    check(
      'riders_capacity_check',
      sql`${t.activeCount} >= 0 AND ${t.reservedCount} >= 0 AND ${t.activeCount} + ${t.reservedCount} <= ${t.capacity}`,
    ),
  ],
);

export type Rider = typeof riders.$inferSelect;
export type RiderNew = typeof riders.$inferInsert;
