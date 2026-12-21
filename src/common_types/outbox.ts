import type { TrackSignal } from '../common_enums/enums.js';

// Stored as JSON in outbox.payload; the topic decides the payload shape.
export interface OutboxPayloads {
  'dispatch.requested': { order_id: string };
  'offer.expire': { offer_id: string; order_id: string };
  'order.event': { type: TrackSignal; order_id: string };
}
