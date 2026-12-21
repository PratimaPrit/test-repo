import { sql, type SQL } from 'drizzle-orm';
import {
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  uniqueIndex,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type { ActorRole, OrderStatus, PaymentStatus } from '../../common_enums/enums.js';
import type { OrderItem } from '../../common_types/orders.js';
import { idOf, instant, money } from './columns.js';
import { users } from './users.js';

// Each predicate is written once and shared by the partial index and the queries that must hit it.
// Status values are SQL literals on purpose: a bound parameter would not provably match the index predicate.
const waiting = (t: { status: AnyPgColumn; riderId: AnyPgColumn }): SQL =>
  sql`${t.status} = 'READY' AND ${t.riderId} IS NULL`;
const active = (t: { status: AnyPgColumn }): SQL => sql`${t.status} IN ('READY', 'PICKED_UP')`;

export const orders = pgTable(
  'orders',
  {
    id: idOf<'order'>('id').primaryKey(),
    customerId: idOf<'customer'>('customer_id')
      .notNull()
      .references(() => users.id),
    restaurantId: idOf<'restaurant'>('restaurant_id')
      .notNull()
      .references(() => users.id),
    riderId: idOf<'rider'>('rider_id').references(() => users.id),
    status: text('status').$type<OrderStatus>().notNull(),
    paymentStatus: text('payment_status').$type<PaymentStatus>().notNull(),
    items: jsonb('items').$type<OrderItem[]>().notNull(),
    total: money('total').notNull(),
    pickupLat: doublePrecision('pickup_lat').notNull(),
    pickupLng: doublePrecision('pickup_lng').notNull(),
    dropoffLat: doublePrecision('dropoff_lat').notNull(),
    dropoffLng: doublePrecision('dropoff_lng').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    batchId: idOf<'batch'>('batch_id'),
    dispatchRound: integer('dispatch_round').notNull(),
    surgeRatio: numeric('surge_ratio', { precision: 6, scale: 2, mode: 'number' }),
    promisedAt: instant('promised_at').notNull(),
    cancelReason: text('cancel_reason'),
    cancelledBy: text('cancelled_by').$type<ActorRole>(),
    createdAt: instant('created_at').notNull(),
    updatedAt: instant('updated_at').notNull(),
    paidAt: instant('paid_at'),
    acceptedAt: instant('accepted_at'),
    readyAt: instant('ready_at'),
    assignedAt: instant('assigned_at'),
    pickedUpAt: instant('picked_up_at'),
    deliveredAt: instant('delivered_at'),
    cancelledAt: instant('cancelled_at'),
  },
  (t) => [
    check('orders_total_check', sql`${t.total} >= 0`),
    uniqueIndex('orders_idem').on(t.customerId, t.idempotencyKey),
    index('orders_waiting').on(t.readyAt).where(waiting(t)),
    index('orders_rider_active').on(t.riderId).where(active(t)),
    index('orders_customer').on(t.customerId, t.createdAt.desc()),
  ],
);

export const orderWaiting = waiting(orders);
export const orderActive = active(orders);

export type Order = typeof orders.$inferSelect;
export type OrderNew = Omit<typeof orders.$inferInsert, 'createdAt' | 'updatedAt' | 'promisedAt'>;
