import type { DelayReportResponse, StatsResponse } from '../../api_models/admin.js';
import type { DelayReason } from '../../common_enums/enums.js';
import type { OrderId } from '../../common_utils/id_type.js';
import { countExpiredOffers } from '../../storage_impl/offers.js';
import {
  countOrdersByStatus,
  countWaitingOrders,
  dispatchLatencyLastHour,
  findOrdersCreatedSince,
} from '../../storage_impl/orders.js';
import { countOutbox } from '../../storage_impl/outbox.js';
import type { AppState } from '../routes/app.js';
import { classifyDelay } from './support/delay.js';

export const REPORT_PAGE = 500;

// Whether an order is delayed is decided by classifyDelay, not by SQL, so the whole window is read (a page at a
// time) and the limit applies to delayed orders only: `summary` counts every one, `orders` lists the newest `limit`.
export async function delayReport(
  state: Pick<AppState, 'store'>,
  sinceHours: number,
  limit: number,
  pageSize: number,
): Promise<DelayReportResponse> {
  const { conn } = state.store;
  const now = new Date();
  const summary: Partial<Record<DelayReason, number>> = {};
  const delayed: DelayReportResponse['orders'] = [];
  let after: OrderId | undefined;
  let more = true;
  while (more) {
    const page = await findOrdersCreatedSince(conn, sinceHours, pageSize, after);
    const expired = await countExpiredOffers(
      conn,
      page.map((order) => order.id),
    );
    const found = page
      .map((order) => ({
        order_id: order.id,
        status: order.status,
        ...classifyDelay(order, expired.get(order.id) ?? 0, now),
      }))
      .filter((row) => row.is_late || row.reason_code !== 'ON_TIME');
    for (const row of found) summary[row.reason_code] = (summary[row.reason_code] ?? 0) + 1;
    delayed.push(...found.slice(0, limit - delayed.length));
    after = page.at(-1)?.id;
    more = page.length === pageSize;
  }
  return { summary, orders: delayed };
}

export async function stats(state: Pick<AppState, 'store' | 'queue' | 'locations' | 'hub'>): Promise<StatsResponse> {
  const { conn } = state.store;
  const [byStatus, waiting, online, queue, outboxPending, latency] = await Promise.all([
    countOrdersByStatus(conn),
    countWaitingOrders(conn),
    state.locations.onlineCount(),
    state.queue.counts(),
    countOutbox(conn),
    dispatchLatencyLastHour(conn),
  ]);
  return {
    orders_by_status: Object.fromEntries(byStatus.map((row) => [row.status, row.n])),
    waiting_orders: waiting,
    online_riders: online,
    queue,
    outbox_pending: outboxPending,
    dispatch_latency_ms: latency,
    sse_connections: state.hub.streams,
  };
}
