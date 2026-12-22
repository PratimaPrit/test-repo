import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { OrderIdSchema } from '../../../api_models/common.js';
import type { DelayAnalysis } from '../../../api_models/support.js';
import type { OrderStatus, PaymentStatus } from '../../../common_enums/enums.js';
import { haversine } from '../../../common_utils/geo.js';
import type { UserActor } from '../../../domain_models/actor.js';
import type { Order } from '../../../domain_models/order.js';
import { countExpiredOffers } from '../../../storage_impl/offers.js';
import { findOrder, findRecentOrdersOfCustomer } from '../../../storage_impl/orders.js';
import type { AppState } from '../../routes/app.js';
import { etaAt, isoOrNull } from '../../types/transformers.js';
import { trackingContext } from '../orders.js';
import { estimate } from '../tracking/eta.js';
import { classifyDelay } from './delay.js';
import type { OrderId } from '../../../common_utils/id_type.js';

export const TOOL_NAMES = ['get_order_status', 'get_delay_analysis', 'list_my_orders'] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const OrderInput = Type.Object({ order_id: OrderIdSchema });
const NoInput = Type.Object({});

export const TOOL_DEFINITIONS = [
  {
    name: 'get_order_status',
    description: 'Current status, timestamps, rider distance and ETA of one of the customer’s orders.',
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_delay_analysis',
    description: 'Whether an order is late, by how much, and the classified reason with per-stage timings.',
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'list_my_orders',
    description: 'The customer’s five most recent orders.',
    input_schema: { type: 'object' as const, properties: {} },
  },
] satisfies { name: ToolName; description: string; input_schema: object }[];

export interface ToolError {
  error: 'ORDER_NOT_FOUND' | 'UNKNOWN_TOOL';
}

export interface OrderStatusReport {
  order_id: OrderId;
  status: OrderStatus;
  payment_status: PaymentStatus;
  placed_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  rider_assigned: boolean;
  rider_distance_m: number | null;
  eta_seconds: number | null;
  eta_at: string | null;
  promised_at: string;
}

export interface OrderListing {
  orders: { order_id: OrderId; status: OrderStatus; placed_at: string }[];
}

export interface ToolCall {
  name: ToolName;
  // what the tool was run with, after validation: the model's raw input is never recorded
  input: { order_id?: OrderId };
  output: unknown;
}

export interface SupportTools {
  readonly calls: readonly ToolCall[];
  getOrderStatus(orderId: OrderId): Promise<OrderStatusReport | ToolError>;
  getDelayAnalysis(orderId: OrderId): Promise<DelayAnalysis | ToolError>;
  listMyOrders(): Promise<OrderListing>;
  // entry point for model-chosen calls: name and input are untrusted
  invoke(name: string, input: unknown): Promise<unknown>;
}

const NOT_FOUND: ToolError = { error: 'ORDER_NOT_FOUND' };

// Read-only and bound to the caller on the server: an order id chosen by the model is re-authorized on every call.
// The roles that may ask support: a customer about their own orders, an admin about any order.
export type SupportCaller = UserActor<'customer' | 'admin'>;

export function makeTools(state: Pick<AppState, 'store' | 'locations'>, caller: SupportCaller): SupportTools {
  const { conn } = state.store;
  const calls: ToolCall[] = [];

  async function owned(orderId: OrderId): Promise<Order | undefined> {
    const order = await findOrder(conn, orderId);
    return order && (caller.role === 'admin' || order.customerId === caller.id) ? order : undefined;
  }

  async function statusOf(order: Order) {
    const { riderPos, siblings } = await trackingContext(state, order);
    const etaSeconds = estimate(order, riderPos, siblings, Date.now());
    const nextStop = order.status === 'READY' ? order.pickup : order.dropoff;
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      placed_at: order.createdAt.toISOString(),
      accepted_at: isoOrNull(order.acceptedAt),
      ready_at: isoOrNull(order.readyAt),
      assigned_at: isoOrNull(order.assignedAt),
      picked_up_at: isoOrNull(order.pickedUpAt),
      delivered_at: isoOrNull(order.deliveredAt),
      cancelled_at: isoOrNull(order.cancelledAt),
      rider_assigned: order.riderId !== null,
      rider_distance_m: riderPos && Math.round(haversine(riderPos, nextStop)),
      eta_seconds: etaSeconds,
      eta_at: etaAt(etaSeconds),
      promised_at: order.promisedAt.toISOString(),
    };
  }

  async function recorded<T>(name: ToolName, input: ToolCall['input'], run: () => Promise<T>): Promise<T> {
    const output = await run();
    calls.push({ name, input, output });
    return output;
  }

  const tools: SupportTools = {
    calls,

    getOrderStatus: (orderId) =>
      recorded('get_order_status', { order_id: orderId }, async () => {
        const order = await owned(orderId);
        return order ? statusOf(order) : NOT_FOUND;
      }),

    getDelayAnalysis: (orderId) =>
      recorded('get_delay_analysis', { order_id: orderId }, async () => {
        const order = await owned(orderId);
        return order
          ? classifyDelay(order, (await countExpiredOffers(conn, [order.id])).get(order.id) ?? 0, new Date())
          : NOT_FOUND;
      }),

    listMyOrders: () =>
      recorded('list_my_orders', {}, async () => ({
        orders: (caller.role === 'customer' ? await findRecentOrdersOfCustomer(conn, caller.id, 5) : []).map(
          (order) => ({
            order_id: order.id,
            status: order.status,
            placed_at: order.createdAt.toISOString(),
          }),
        ),
      })),

    async invoke(name, input) {
      if (name === 'list_my_orders' && Value.Check(NoInput, input)) {
        return tools.listMyOrders();
      } else if (!Value.Check(OrderInput, input)) {
        return NOT_FOUND;
      } else if (name === 'get_order_status') {
        return tools.getOrderStatus(input.order_id);
      } else if (name === 'get_delay_analysis') {
        return tools.getDelayAnalysis(input.order_id);
      } else {
        return { error: 'UNKNOWN_TOOL' } satisfies ToolError;
      }
    },
  };
  return tools;
}
