import { Type, type Static } from 'typebox';
import { ORDER_STATUSES } from '../common_enums/enums.js';
import { literalUnion, Nullable, OrderIdSchema } from './common.js';
import { DelayAnalysis } from './support.js';

export const DelayReportRequest = Type.Object({
  since_hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
});

export const DelayReportResponse = Type.Object({
  summary: Type.Record(Type.String(), Type.Integer()),
  orders: Type.Array(
    Type.Object({ order_id: OrderIdSchema, status: literalUnion(ORDER_STATUSES), ...DelayAnalysis.properties }),
  ),
});
export type DelayReportResponse = Static<typeof DelayReportResponse>;

export const StatsResponse = Type.Object({
  orders_by_status: Type.Record(Type.String(), Type.Integer()),
  waiting_orders: Type.Integer(),
  online_riders: Type.Integer(),
  queue: Type.Object({ waiting: Type.Integer(), active: Type.Integer(), delayed: Type.Integer() }),
  outbox_pending: Type.Integer(),
  dispatch_latency_ms: Type.Object({ p50: Nullable(Type.Number()), p95: Nullable(Type.Number()) }),
  sse_connections: Type.Integer(),
});
export type StatsResponse = Static<typeof StatsResponse>;
