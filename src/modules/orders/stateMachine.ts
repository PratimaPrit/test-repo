import type { EnteredStatus } from '../../db/query/orders.js';
import type { OrderRow } from '../../db/schema/index.js';
import type { Actor } from '../../shared/actor.js';
import type { OrderStatus } from '../../shared/enums.js';

export const TRANSITIONS: Record<OrderStatus, readonly EnteredStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

// How an actor relates to one order. Authorization is decided on this, never on the bare role.
export type Party = 'customer' | 'restaurant' | 'rider' | 'admin' | 'system';

export function canMove(from: OrderStatus, to: OrderStatus): to is EnteredStatus {
  return (TRANSITIONS[from] as readonly OrderStatus[]).includes(to);
}

export function partyOf(order: Pick<OrderRow, 'customerId' | 'restaurantId' | 'riderId'>, actor: Actor): Party | null {
  switch (actor.role) {
    case 'system':
    case 'admin':
      return actor.role;
    case 'customer':
      return order.customerId === actor.id ? 'customer' : null;
    case 'restaurant':
      return order.restaurantId === actor.id ? 'restaurant' : null;
    case 'rider':
      return order.riderId === actor.id ? 'rider' : null;
  }
}

export function performers(from: OrderStatus, to: EnteredStatus): readonly Party[] {
  switch (to) {
    case 'ACCEPTED':
    case 'READY':
      return ['restaurant', 'admin', 'system'];
    case 'PICKED_UP':
    case 'DELIVERED':
      return ['rider', 'admin'];
    case 'CANCELLED':
      if (from === 'PICKED_UP') return ['admin'];
      if (from === 'READY') return ['restaurant', 'admin'];
      return ['customer', 'restaurant', 'admin'];
  }
}
