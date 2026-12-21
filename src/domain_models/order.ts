import type { ActorRole, OrderStatus, PaymentStatus } from '../common_enums/enums.js';
import type { OrderItem } from '../common_types/orders.js';
import type { Point } from '../common_utils/geo.js';
import type { BatchId, CustomerId, OrderId, RestaurantId, RiderId } from '../common_utils/id_type.js';
import type * as storage from '../drizzle_models/schema/orders.js';

export type { OrderItem };

export interface Order {
  id: OrderId;
  customerId: CustomerId;
  restaurantId: RestaurantId;
  riderId: RiderId | null;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  items: OrderItem[] | null;
  total: number;
  pickup: Point;
  dropoff: Point;
  idempotencyKey: string;
  requestHash: string;
  batchId: BatchId | null;
  dispatchRound: number;
  surgeRatio: number | null;
  promisedAt: Date;
  cancelReason: string | null;
  cancelledBy: ActorRole | null;
  createdAt: Date;
  updatedAt: Date;
  paidAt: Date | null;
  acceptedAt: Date | null;
  readyAt: Date | null;
  assignedAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
}

// What core must decide to place an order. Everything else on the row is set by later transitions.
export interface OrderNew {
  id: OrderId;
  customerId: CustomerId;
  restaurantId: RestaurantId;
  items: OrderItem[] | null;
  total: number;
  pickup: Point;
  dropoff: Point;
  idempotencyKey: string;
  requestHash: string;
  promisedInSeconds: number;
}

export function orderFromStorage(row: storage.Order): Order {
  const { pickupLat, pickupLng, dropoffLat, dropoffLng, ...rest } = row;
  return { ...rest, pickup: { lat: pickupLat, lng: pickupLng }, dropoff: { lat: dropoffLat, lng: dropoffLng } };
}

// Initial business values live here, in the application; the table has no column defaults.
export function orderToStorageNew(order: OrderNew): storage.OrderNew {
  const { pickup, dropoff, promisedInSeconds: _promise, ...rest } = order;
  return {
    ...rest,
    status: 'PLACED',
    paymentStatus: 'pending',
    dispatchRound: 0,
    pickupLat: pickup.lat,
    pickupLng: pickup.lng,
    dropoffLat: dropoff.lat,
    dropoffLng: dropoff.lng,
  };
}
