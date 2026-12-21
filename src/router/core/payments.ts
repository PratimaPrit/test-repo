import { randomUUID } from 'node:crypto';
import type { IncomingWebhookEvent } from '../../api_models/payments.js';
import { SYSTEM, type UserActor } from '../../domain_models/actor.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import { insertOrderEvent } from '../../storage_impl/order_events.js';
import { findOrder, lockOrder, markOrderPaid, markOrderPaymentFailed, markOrderRefundDue } from '../../storage_impl/orders.js';
import { recordPaymentEvent } from '../../storage_impl/payment_events.js';
import type { AppState } from '../routes/app.js';
import { applyTransition } from './orders.js';

export type WebhookOutcome = 'processed' | 'duplicate' | 'underpaid';

// order totals have two decimals; this absorbs float noise in a matching amount
const AMOUNT_TOLERANCE = 0.005;

export function handleEvent(state: Pick<AppState, 'store'>, event: IncomingWebhookEvent): Promise<WebhookOutcome> {
  const orderId = event.data.order_id;
  return state.store.transaction(async (tx) => {
    const fresh = await recordPaymentEvent(tx, {
      id: event.id,
      type: event.type,
      orderId,
      amount: event.data.amount,
      payload: event,
    });
    if (!fresh) return 'duplicate';

    if (event.type === 'payment.failed') {
      await markOrderPaymentFailed(tx, orderId);
      return 'processed';
    }
    if (event.type !== 'payment.succeeded') return 'processed';

    const order = await lockOrder(tx, orderId);
    // throwing rolls back the event row too, so the provider's retry is processed once the order exists
    if (!order) throw new ApiErrorResponse('ORDER_NOT_FOUND', 'Order not found');
    const meta = { event_id: event.id, amount: event.data.amount };
    const record = (outcome?: string) =>
      insertOrderEvent(tx, { orderId, type: 'payment', actor: SYSTEM, meta: outcome === undefined ? meta : { ...meta, outcome } });

    if (order.status === 'CANCELLED') {
      // the order stays cancelled and is never marked paid: the money is owed back
      await markOrderRefundDue(tx, orderId);
      await record('payment_after_cancel');
      return 'processed';
    }
    if (event.data.amount + AMOUNT_TOLERANCE < order.total) {
      // A payment that does not cover the order is not the payment it is waiting for: it is kept for audit
      // and acknowledged (a retry would not change it), but the order is neither paid nor accepted.
      await record('underpaid');
      return 'underpaid';
    }
    const paid = order.paymentStatus === 'paid' ? order : await markOrderPaid(tx, orderId);
    await record();
    if (paid.status === 'PLACED') await applyTransition(tx, paid, 'ACCEPTED', SYSTEM);
    return 'processed';
  });
}

export async function mockSuccessEvent(state: Pick<AppState, 'store'>, orderId: string, actor: UserActor): Promise<IncomingWebhookEvent> {
  const order = await findOrder(state.store.conn, orderId);
  if (!order || (actor.role !== 'admin' && order.customerId !== actor.id)) {
    throw new ApiErrorResponse('ORDER_NOT_FOUND', 'Order not found');
  }
  return { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } };
}
