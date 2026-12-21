import { Type, type Static } from 'typebox';
import { ORDER_STATUSES, PAYMENT_STATUSES } from '../common_enums/enums.js';
import {
  BatchIdSchema,
  CustomerIdSchema,
  IsoTime,
  literalUnion,
  Nullable,
  OrderIdSchema,
  PointSchema,
  RestaurantIdSchema,
  RiderIdSchema,
} from './common.js';

const ItemRequest = Type.Object({
  name: Type.Optional(Type.String({ maxLength: 120 })),
  quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  price: Type.Optional(Type.Number({ minimum: 0, maximum: 100_000 })),
});

export const OrderCreateRequest = Type.Object({
  restaurant_id: RestaurantIdSchema,
  items: Type.Optional(Type.Array(ItemRequest, { maxItems: 100 })),
  total: Type.Optional(Type.Number({ minimum: 0, maximum: 1_000_000_000 })),
  dropoff: Type.Optional(PointSchema),
});
export type OrderCreateRequest = Static<typeof OrderCreateRequest>;

export const IdempotencyHeaders = Type.Object({
  'idempotency-key': Type.String({
    minLength: 1,
    maxLength: 255,
    description: 'Required. A client-chosen key, unique per order, that makes the create safe to retry.',
  }),
});

export const OrderStatusUpdateRequest = Type.Object({
  status: literalUnion(ORDER_STATUSES),
  reason: Type.Optional(Type.String({ maxLength: 200 })),
});

export const OrderResponse = Type.Object({
  id: OrderIdSchema,
  status: literalUnion(ORDER_STATUSES),
  total: Type.Number(),
  customer_id: CustomerIdSchema,
  restaurant_id: RestaurantIdSchema,
  rider_id: Nullable(RiderIdSchema),
  items: Nullable(
    Type.Array(
      Type.Object({
        name: Type.Optional(Type.String()),
        quantity: Type.Optional(Type.Integer()),
        price: Type.Optional(Type.Number()),
      }),
    ),
  ),
  payment_status: literalUnion(PAYMENT_STATUSES),
  pickup: PointSchema,
  dropoff: PointSchema,
  batch_id: Nullable(BatchIdSchema),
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
