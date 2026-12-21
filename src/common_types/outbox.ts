import type { TrackSignal } from '../common_enums/enums.js';
import type { OfferId, OrderId } from '../common_utils/id_type.js';

// Stored as JSON in outbox.payload; the topic decides the payload shape.
export interface OutboxPayloads {
  'dispatch.requested': { order_id: OrderId };
  'offer.expire': { offer_id: OfferId; order_id: OrderId };
  'order.event': { type: TrackSignal; order_id: OrderId };
}
