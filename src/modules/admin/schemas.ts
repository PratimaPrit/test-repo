import { Type } from 'typebox';
import { literalUnion, ORDER_STATUSES } from '../../shared/enums.js';
import { Nullable, Uuid } from '../../shared/http.js';
import { DelaySchema } from '../support/schemas.js';

export const DelaysQuery = Type.Object({
  since_hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
});

export const DelaysResponse = Type.Object({
  summary: Type.Record(Type.String(), Type.Integer()),
  orders: Type.Array(
    Type.Object({ order_id: Uuid, status: literalUnion(ORDER_STATUSES), ...DelaySchema.properties }),
  ),
});

export const StatsResponse = Type.Object({
  orders_by_status: Type.Record(Type.String(), Type.Integer()),
  waiting_orders: Type.Integer(),
  online_riders: Type.Integer(),
  queue: Type.Object({ waiting: Type.Integer(), active: Type.Integer(), delayed: Type.Integer() }),
  outbox_pending: Type.Integer(),
  dispatch_latency_ms: Type.Object({ p50: Nullable(Type.Number()), p95: Nullable(Type.Number()) }),
  sse_connections: Type.Integer(),
});
