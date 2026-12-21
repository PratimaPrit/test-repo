import { Type, type Static } from 'typebox';
import { IsoTime, Nullable, OfferIdSchema, OrderIdSchema, PointSchema, RiderIdSchema } from './common.js';
import { OrderResponse } from './orders.js';

export const OfferParams = Type.Object({ id: RiderIdSchema, offerId: OfferIdSchema });

export const RiderLocationResponse = Type.Object({ ok: Type.Literal(true), online: Type.Literal(true), ts: IsoTime });

export const RiderResponse = Type.Object({
  id: RiderIdSchema,
  capacity: Type.Integer(),
  active_orders: Type.Integer(),
  pending_offers: Type.Integer(),
  online: Type.Boolean(),
  location: Nullable(PointSchema),
  last_seen_at: Nullable(IsoTime),
});
export type RiderResponse = Static<typeof RiderResponse>;

export const RiderRouteResponse = Type.Object({
  stops: Type.Array(
    Type.Object({
      type: Type.Enum(['pickup', 'dropoff']),
      order_id: OrderIdSchema,
      lat: Type.Number(),
      lng: Type.Number(),
      eta_seconds: Nullable(Type.Integer()),
    }),
  ),
});
export type RiderRouteResponse = Static<typeof RiderRouteResponse>;

export const OfferResponse = Type.Object({
  offer_id: OfferIdSchema,
  order_id: OrderIdSchema,
  expires_at: IsoTime,
  distance_m: Type.Integer(),
  pickup: PointSchema,
  dropoff: PointSchema,
  batched_with: Nullable(OrderIdSchema),
});
export type OfferResponse = Static<typeof OfferResponse>;

export const OfferListResponse = Type.Object({ offers: Type.Array(OfferResponse) });

export const OfferAcceptResponse = Type.Object({
  offer_id: OfferIdSchema,
  order_id: OrderIdSchema,
  status: Type.Literal('ACCEPTED'),
  order: OrderResponse,
});
