import { sql, type SQL } from 'drizzle-orm';
import { index, integer, pgTable, text, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { OfferStatus } from '../../common_enums/enums.js';
import { idOf, instant } from './columns.js';
import { orders } from './orders.js';
import { riders } from './riders.js';

const pending = (t: { status: AnyPgColumn }): SQL => sql`${t.status} = 'PENDING'`;
const accepted = (t: { status: AnyPgColumn }): SQL => sql`${t.status} = 'ACCEPTED'`;

export const offers = pgTable(
  'offers',
  {
    id: idOf<'offer'>('id').primaryKey(),
    orderId: idOf<'order'>('order_id')
      .notNull()
      .references(() => orders.id),
    riderId: idOf<'rider'>('rider_id')
      .notNull()
      .references(() => riders.userId),
    status: text('status').$type<OfferStatus>().notNull(),
    round: integer('round').notNull(),
    distanceM: integer('distance_m').notNull(),
    batchedWith: idOf<'order'>('batched_with'),
    createdAt: instant('created_at').notNull(),
    expiresAt: instant('expires_at').notNull(),
    respondedAt: instant('responded_at'),
  },
  (t) => [
    // these two indexes are the database-level guarantee that an order never has two riders
    uniqueIndex('offers_one_pending_per_order').on(t.orderId).where(pending(t)),
    uniqueIndex('offers_one_accepted_per_order').on(t.orderId).where(accepted(t)),
    index('offers_rider_pending').on(t.riderId).where(pending(t)),
    index('offers_pending_expiry').on(t.expiresAt).where(pending(t)),
    index('offers_order_round').on(t.orderId, t.round),
  ],
);

export const offerPending = pending(offers);

export type Offer = typeof offers.$inferSelect;
export type OfferNew = Omit<typeof offers.$inferInsert, 'createdAt' | 'expiresAt' | 'respondedAt' | 'status'>;
