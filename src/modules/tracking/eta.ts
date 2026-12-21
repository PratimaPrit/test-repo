import type { OrderRow } from '../../db/schema/index.js';
import { haversine, travelSeconds, type Point } from '../../shared/geo.js';
import { dropoffOf, pickupOf } from '../orders/points.js';

const PREP_S = 600;
const ASSIGN_WAIT_S = 180;
const PICKUP_DWELL_S = 120;
const DROPOFF_DWELL_S = 60;
const MIN_TRANSIT_S = 60;

export interface Stop extends Point {
  type: 'pickup' | 'dropoff';
  orderId: string;
  etaSeconds: number;
}

export interface Route {
  stops: Stop[];
  // seconds until each order's dropoff
  etaByOrder: ReadonlyMap<string, number>;
  lengthM: number;
  end: Point;
}

type Pending = Pick<Stop, 'type' | 'orderId' | 'lat' | 'lng'>;

function takeNearest(from: Point, remaining: Pending[]): Pending {
  let best = 0;
  for (let i = 1; i < remaining.length; i++) {
    if (haversine(from, remaining[i]) < haversine(from, remaining[best])) best = i;
  }
  return remaining.splice(best, 1)[0];
}

// Greedy nearest-neighbour: every outstanding pickup first, then every dropoff.
export function routeFor(start: Point, activeOrders: readonly OrderRow[]): Route {
  const legs: Pending[][] = [
    activeOrders.filter((o) => o.status === 'READY').map((o) => ({ type: 'pickup', orderId: o.id, ...pickupOf(o) })),
    activeOrders.map((o) => ({ type: 'dropoff', orderId: o.id, ...dropoffOf(o) })),
  ];
  const stops: Stop[] = [];
  const etaByOrder = new Map<string, number>();
  let at = start;
  let clock = 0;
  let lengthM = 0;
  for (const leg of legs) {
    while (leg.length > 0) {
      const next = takeNearest(at, leg);
      clock += travelSeconds(at, next);
      lengthM += haversine(at, next);
      const etaSeconds = Math.round(clock);
      stops.push({ ...next, etaSeconds });
      if (next.type === 'dropoff') etaByOrder.set(next.orderId, etaSeconds);
      clock += next.type === 'pickup' ? PICKUP_DWELL_S : DROPOFF_DWELL_S;
      at = { lat: next.lat, lng: next.lng };
    }
  }
  return { stops, etaByOrder, lengthM, end: at };
}

const secondsSince = (then: Date | null, nowMs: number) => (then === null ? 0 : Math.max(0, (nowMs - then.getTime()) / 1000));

// `siblings` are the rider's other active orders; they matter because a batched rider serves them on the way.
export function estimate(order: OrderRow, riderPos: Point | null, siblings: readonly OrderRow[], nowMs: number): number | null {
  const direct = travelSeconds(pickupOf(order), dropoffOf(order));
  switch (order.status) {
    case 'DELIVERED':
      return 0;
    case 'CANCELLED':
      return null;
    case 'PLACED':
    case 'ACCEPTED':
      return Math.round(Math.max(0, PREP_S - secondsSince(order.acceptedAt, nowMs)) + PICKUP_DWELL_S + direct);
    case 'READY':
    case 'PICKED_UP': {
      if (order.riderId === null) return Math.round(ASSIGN_WAIT_S + PICKUP_DWELL_S + direct);
      if (riderPos !== null) return routeFor(riderPos, [order, ...siblings]).etaByOrder.get(order.id) ?? null;
      if (order.status === 'READY') return Math.round(PICKUP_DWELL_S + direct);
      return Math.round(Math.max(MIN_TRANSIT_S, direct - secondsSince(order.pickedUpAt, nowMs)));
    }
  }
}
