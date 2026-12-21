import type { OrderResponse } from '../../api_models/orders.js';
import type { OfferResponse, RiderResponse, RiderRouteResponse } from '../../api_models/riders.js';
import type { UserResponse } from '../../api_models/user.js';
import type { OpenOffer } from '../../domain_models/offer.js';
import type { User } from '../../domain_models/user.js';
import type { OrderView } from '../core/orders.js';
import type { RiderRoute, RiderState } from '../core/riders.js';

// Domain models never leave the process as they are: every response body is built here, field by field.

export const iso = (value: Date) => value.toISOString();
export const isoOrNull = (value: Date | null) => value?.toISOString() ?? null;
export const etaAt = (etaSeconds: number | null): string | null =>
  etaSeconds === null ? null : new Date(Date.now() + etaSeconds * 1000).toISOString();

export function userResponse(user: User): UserResponse {
  return { id: user.id, role: user.role, name: user.name, email: user.email };
}

export function orderResponse({ order, etaSeconds }: OrderView): OrderResponse {
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    items: order.items,
    payment_status: order.paymentStatus,
    pickup: order.pickup,
    dropoff: order.dropoff,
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

export function offerResponse({ offer, order }: OpenOffer): OfferResponse {
  return {
    offer_id: offer.id,
    order_id: offer.orderId,
    expires_at: iso(offer.expiresAt),
    distance_m: offer.distanceM,
    pickup: order.pickup,
    dropoff: order.dropoff,
    batched_with: offer.batchedWith,
  };
}

export function riderResponse({ rider, pendingOffers, position }: RiderState): RiderResponse {
  return {
    id: rider.id,
    capacity: rider.capacity,
    active_orders: rider.activeCount,
    pending_offers: pendingOffers,
    online: position !== null,
    location: position && { lat: position.lat, lng: position.lng },
    last_seen_at: position && iso(new Date(position.ts)),
  };
}

export function riderRouteResponse({ stops, timed }: RiderRoute): RiderRouteResponse {
  return {
    stops: stops.map((stop) => ({
      type: stop.type,
      order_id: stop.orderId,
      lat: stop.lat,
      lng: stop.lng,
      eta_seconds: timed ? stop.etaSeconds : null,
    })),
  };
}
