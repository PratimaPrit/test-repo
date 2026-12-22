import type { Connection, Transaction } from '../drizzle_models/lib.js';
import * as query from '../drizzle_models/query/orders.js';
import { orderFromStorage, orderToStorageNew, type Order, type OrderNew } from '../domain_models/order.js';
import { many, one, optional } from './utils.js';

export const findOrder = optional(query.findOrder, orderFromStorage);
export const lockOrder = optional(query.lockOrder, orderFromStorage);
export const findOrderByIdempotencyKey = optional(query.findOrderByIdempotencyKey, orderFromStorage);
export const setOrderStatus = one(query.setOrderStatus, orderFromStorage);
export const markOrderPaid = one(query.markOrderPaid, orderFromStorage);
export const assignRider = one(query.assignRider, orderFromStorage);
export const findActiveOrdersOfRiders = many(query.findActiveOrdersOfRiders, orderFromStorage);
export const findRecentOrdersOfCustomer = many(query.findRecentOrdersOfCustomer, orderFromStorage);
export const findOrdersCreatedSince = many(query.findOrdersCreatedSince, orderFromStorage);

export const findActiveOrdersOfRider = (conn: Connection, riderId: RiderId) =>
  findActiveOrdersOfRiders(conn, [riderId]);

// undefined when (customer, idempotency key) already has an order
export async function insertOrder(tx: Transaction, order: OrderNew): Promise<Order | undefined> {
  const row = await query.insertOrder(tx, orderToStorageNew(order), order.promisedInSeconds);
  return row && orderFromStorage(row);
}

// these return ids, counts, versions or nothing, so the queries are the interface
export {
  advanceDispatchRound,
  findOrderVersions,
  countOrdersByStatus,
  countWaitingOrders,
  dispatchLatencyLastHour,
  findOtherActiveOrderIds,
  findUndispatchedOrderIds,
  markOrderPaymentFailed,
  markOrderRefundDue,
  recordSurge,
  setBatch,
} from '../drizzle_models/query/orders.js';
import type { RiderId } from '../common_utils/id_type.js';
