import type { OrderRow } from '../../db/schema/index.js';
import { iso, isoOrNull } from '../../shared/http.js';
import { dropoffOf, pickupOf } from './points.js';
import type { OrderBody } from './schemas.js';

export interface OrderView {
  order: OrderRow;
  etaSeconds: number | null;
}

export const etaAt = (etaSeconds: number | null): string | null =>
  etaSeconds === null ? null : new Date(Date.now() + etaSeconds * 1000).toISOString();

export function serializeOrder({ order, etaSeconds }: OrderView): OrderBody {
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    items: order.items,
    payment_status: order.paymentStatus,
    pickup: pickupOf(order),
    dropoff: dropoffOf(order),
    batch_id: order.batchId,
    eta_seconds: etaSeconds,
    eta_at: etaAt(etaSeconds),
    promised_at: iso(order.promisedAt),
    created_at: iso(order.createdAt),
    paid_at: isoOrNull(order.paidAt),
    accepted_at: isoOrNull(order.acceptedAt),
    ready_at: isoOrNull(order.readyAt),
    assigned_at: isoOrNull(order.assignedAt),
    picked_up_at: isoOrNull(order.pickedUpAt),
    delivered_at: isoOrNull(order.deliveredAt),
    cancelled_at: isoOrNull(order.cancelledAt),
    cancel_reason: order.cancelReason,
    updated_at: iso(order.updatedAt),
  };
}
