import { Type, type Static } from 'typebox';
import { IsoTime, Nullable, PointSchema, Uuid } from './common.js';
import { OrderResponse } from './orders.js';

export const OfferParams = Type.Object({ id: Uuid, offerId: Uuid });

export const RiderLocationResponse = Type.Object({ ok: Type.Literal(true), online: Type.Literal(true), ts: IsoTime });

export const RiderResponse = Type.Object({
  id: Uuid,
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
      order_id: Uuid,
      lat: Type.Number(),
      lng: Type.Number(),
      eta_seconds: Nullable(Type.Integer()),
    }),
  ),
});
export type RiderRouteResponse = Static<typeof RiderRouteResponse>;

export const OfferResponse = Type.Object({
  offer_id: Uuid,
  order_id: Uuid,
  expires_at: IsoTime,
  distance_m: Type.Integer(),
  pickup: PointSchema,
  dropoff: PointSchema,
  batched_with: Nullable(Uuid),
});
export type OfferResponse = Static<typeof OfferResponse>;

export const OfferListResponse = Type.Object({ offers: Type.Array(OfferResponse) });

export const OfferAcceptResponse = Type.Object({
  offer_id: Uuid,
  order_id: Uuid,
  status: Type.Literal('ACCEPTED'),
  order: OrderResponse,
});
