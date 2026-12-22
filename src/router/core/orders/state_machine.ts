import type { EnteredOrderStatus, OrderStatus, TerminalOrderStatus } from '../../../common_enums/enums.js';
import type { Actor } from '../../../domain_models/actor.js';
import type { Order } from '../../../domain_models/order.js';

// The type forbids an exit from a terminal status: giving DELIVERED or CANCELLED a target does not compile.
export const TRANSITIONS: {
  [S in OrderStatus]: S extends TerminalOrderStatus ? readonly [] : readonly EnteredOrderStatus[];
} = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

// How an actor relates to one order. Authorization is decided on this, never on the bare role.
export type Party = 'customer' | 'restaurant' | 'rider' | 'admin' | 'system';

export function canMove(from: OrderStatus, to: OrderStatus): to is EnteredOrderStatus {
  return (TRANSITIONS[from] as readonly OrderStatus[]).includes(to);
}

export function partyOf(order: Pick<Order, 'customerId' | 'restaurantId' | 'riderId'>, actor: Actor): Party | null {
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

export function performers(from: OrderStatus, to: EnteredOrderStatus): readonly Party[] {
  switch (to) {
    case 'ACCEPTED':
    case 'READY':
      return ['restaurant', 'admin', 'system'];
    case 'PICKED_UP':
    case 'DELIVERED':
      return ['rider', 'admin'];
    case 'CANCELLED':
      return from === 'PICKED_UP'
        ? ['admin']
        : from === 'READY'
          ? ['restaurant', 'admin']
          : ['customer', 'restaurant', 'admin'];
  }
}
