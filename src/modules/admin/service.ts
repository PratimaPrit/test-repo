import type { Static } from 'typebox';
import type { Deps } from '../../container.js';
import { countExpiredOffers } from '../../db/query/offers.js';
import { countOrdersByStatus, countWaitingOrders, dispatchLatencyLastHour, findOrdersCreatedSince } from '../../db/query/orders.js';
import { countOutbox } from '../../db/query/outbox.js';
import type { DelayReason } from '../../shared/enums.js';
import { classifyDelay } from '../support/delay.js';
import type { DelaysResponse, StatsResponse } from './schemas.js';

export async function delayReport(deps: Pick<Deps, 'db'>, sinceHours: number, limit: number): Promise<Static<typeof DelaysResponse>> {
  const { orm } = deps.db;
  const recent = await findOrdersCreatedSince(orm, sinceHours, limit);
  const expired = await countExpiredOffers(orm, recent.map((order) => order.id));
  const now = new Date();
  const delayed = recent
    .map((order) => ({ order_id: order.id, status: order.status, ...classifyDelay(order, expired.get(order.id) ?? 0, now) }))
    .filter((row) => row.is_late || row.reason_code !== 'ON_TIME');
  const summary: Partial<Record<DelayReason, number>> = {};
  for (const row of delayed) summary[row.reason_code] = (summary[row.reason_code] ?? 0) + 1;
  return { summary, orders: delayed };
}

export async function stats(deps: Pick<Deps, 'db' | 'queue' | 'locations' | 'hub'>): Promise<Static<typeof StatsResponse>> {
  const { orm } = deps.db;
  const [byStatus, waiting, online, queue, outboxPending, latency] = await Promise.all([
    countOrdersByStatus(orm),
    countWaitingOrders(orm),
    deps.locations.onlineCount(),
    deps.queue.counts(),
    countOutbox(orm),
    dispatchLatencyLastHour(orm),
  ]);
  return {
    orders_by_status: Object.fromEntries(byStatus.map((row) => [row.status, row.n])),
    waiting_orders: waiting,
    online_riders: online,
    queue,
    outbox_pending: outboxPending,
    dispatch_latency_ms: latency,
    sse_connections: deps.hub.streams,
  };
}
