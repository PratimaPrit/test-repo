import { Type, type Static } from 'typebox';
import { literalUnion, ORDER_STATUSES, TRACK_EVENT_TYPES } from '../../shared/enums.js';
import { IsoTime, Nullable, PointSchema, Uuid } from '../../shared/http.js';

// Every SSE frame carries the full current state, so a client never has to merge partial updates.
export const TrackEvent = Type.Object({
  type: literalUnion(TRACK_EVENT_TYPES),
  order_id: Uuid,
  status: literalUnion(ORDER_STATUSES),
  rider_id: Nullable(Uuid),
  rider_location: Nullable(PointSchema),
  eta_seconds: Nullable(Type.Integer()),
  eta_minutes: Nullable(Type.Integer()),
  eta_at: Nullable(IsoTime),
  ts: IsoTime,
});
export type TrackEvent = Static<typeof TrackEvent>;
