import { Type } from 'typebox';
import { IsoTime, Nullable, PointSchema, Uuid } from '../../shared/http.js';
import { OrderSchema } from '../orders/schemas.js';

export const OfferParams = Type.Object({ id: Uuid, offerId: Uuid });

export const PingResponse = Type.Object({ ok: Type.Literal(true), online: Type.Literal(true), ts: IsoTime });

export const RiderProfile = Type.Object({
  id: Uuid,
  capacity: Type.Integer(),
  active_orders: Type.Integer(),
  pending_offers: Type.Integer(),
  online: Type.Boolean(),
  location: Nullable(PointSchema),
  last_seen_at: Nullable(IsoTime),
});

export const RouteResponse = Type.Object({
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

export const OffersResponse = Type.Object({
  offers: Type.Array(
    Type.Object({
      offer_id: Uuid,
      order_id: Uuid,
      expires_at: IsoTime,
      distance_m: Type.Integer(),
      pickup: PointSchema,
      dropoff: PointSchema,
      batched_with: Nullable(Uuid),
    }),
  ),
});

export const AcceptResponse = Type.Object({
  offer_id: Uuid,
  order_id: Uuid,
  status: Type.Literal('ACCEPTED'),
  order: OrderSchema,
});
