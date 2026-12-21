import type { OrderRow } from '../../db/schema/index.js';
import type { Point } from '../../shared/geo.js';

type Located = Pick<OrderRow, 'pickupLat' | 'pickupLng' | 'dropoffLat' | 'dropoffLng'>;

export const pickupOf = (order: Located): Point => ({ lat: order.pickupLat, lng: order.pickupLng });
export const dropoffOf = (order: Located): Point => ({ lat: order.dropoffLat, lng: order.dropoffLng });
