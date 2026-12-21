import { Type, type Static } from 'typebox';
import { ORDER_STATUSES, PAYMENT_STATUSES } from '../common_enums/enums.js';
import { IsoTime, literalUnion, Nullable, PointSchema, Uuid } from './common.js';

const ItemRequest = Type.Object({
  name: Type.Optional(Type.String({ maxLength: 120 })),
  quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  price: Type.Optional(Type.Number({ minimum: 0, maximum: 100_000 })),
});

export const OrderCreateRequest = Type.Object({
  restaurant_id: Uuid,
  items: Type.Optional(Type.Array(ItemRequest, { maxItems: 100 })),
  total: Type.Optional(Type.Number({ minimum: 0, maximum: 1_000_000_000 })),
  dropoff: Type.Optional(PointSchema),
});
export type OrderCreateRequest = Static<typeof OrderCreateRequest>;

export const IdempotencyHeaders = Type.Object({
  'idempotency-key': Type.Optional(
    Type.String({ minLength: 1, maxLength: 255, description: 'Optional. Makes the create safe to retry; omit it and each request is a new order.' }),
  ),
});

export const OrderStatusUpdateRequest = Type.Object({
  status: literalUnion(ORDER_STATUSES),
  reason: Type.Optional(Type.String({ maxLength: 200 })),
});

export const OrderResponse = Type.Object({
  id: Uuid,
  status: literalUnion(ORDER_STATUSES),
  total: Type.Number(),
  customer_id: Uuid,
  restaurant_id: Uuid,
  rider_id: Nullable(Uuid),
  items: Type.Array(
    Type.Object({ name: Type.Optional(Type.String()), quantity: Type.Integer(), price: Type.Number() }),
  ),
  payment_status: literalUnion(PAYMENT_STATUSES),
  pickup: PointSchema,
  dropoff: PointSchema,
  batch_id: Nullable(Uuid),
  eta_seconds: Nullable(Type.Integer()),
  eta_at: Nullable(IsoTime),
  promised_at: IsoTime,
  created_at: IsoTime,
  paid_at: Nullable(IsoTime),
  accepted_at: Nullable(IsoTime),
  ready_at: Nullable(IsoTime),
  assigned_at: Nullable(IsoTime),
  picked_up_at: Nullable(IsoTime),
  delivered_at: Nullable(IsoTime),
  cancelled_at: Nullable(IsoTime),
  cancel_reason: Nullable(Type.String()),
  updated_at: IsoTime,
});
export type OrderResponse = Static<typeof OrderResponse>;
