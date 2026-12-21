import { Type, type Static } from 'typebox';
import { ORDER_STATUSES, TRACK_EVENT_TYPES } from '../common_enums/enums.js';
import { IsoTime, literalUnion, Nullable, OrderIdSchema, PointSchema, RiderIdSchema } from './common.js';

// Every SSE frame carries the full current state, so a client never has to merge partial updates.
export const TrackingEvent = Type.Object({
  type: literalUnion(TRACK_EVENT_TYPES),
  order_id: OrderIdSchema,
  status: literalUnion(ORDER_STATUSES),
  rider_id: Nullable(RiderIdSchema),
  rider_location: Nullable(PointSchema),
  eta_seconds: Nullable(Type.Integer()),
  eta_minutes: Nullable(Type.Integer()),
  eta_at: Nullable(IsoTime),
  ts: IsoTime,
});
export type TrackingEvent = Static<typeof TrackingEvent>;
