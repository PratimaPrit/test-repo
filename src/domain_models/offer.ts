import type { OfferStatus } from '../common_enums/enums.js';
import type { Order } from './order.js';

export interface Offer {
  id: string;
  orderId: string;
  riderId: string;
  status: OfferStatus;
  round: number;
  distanceM: number;
  batchedWith: string | null;
  createdAt: Date;
  expiresAt: Date;
  respondedAt: Date | null;
}

export type OfferNew = Pick<Offer, 'id' | 'orderId' | 'riderId' | 'round' | 'distanceM' | 'batchedWith'>;
export type OfferRef = Pick<Offer, 'id' | 'orderId'>;

export interface LockedOffer extends Offer {
  // evaluated on the database clock in the same statement that takes the lock
  due: boolean;
}

export interface OpenOffer {
  offer: Offer;
  order: Order;
}
