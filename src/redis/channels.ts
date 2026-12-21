import type { TrackSignal } from '../shared/enums.js';

export const ORDER_PATTERN = 'order:*';
export const RIDER_PATTERN = 'rider:*:loc';

export const orderChannel = (orderId: string) => `order:${orderId}`;
export const riderChannel = (riderId: string) => `rider:${riderId}:loc`;

export interface OrderSignalMessage {
  type: TrackSignal;
}

export interface RiderLocationMessage {
  lat: number;
  lng: number;
  ts: number;
}
