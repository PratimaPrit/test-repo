import type { IncomingWebhookEvent } from '../../api_models/payments.js';
import { SYSTEM, type UserActor } from '../../domain_models/actor.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import { insertOrderEvent } from '../../storage_impl/order_events.js';
import type { Transaction } from '../../storage_impl/database/store.js';
import {
  findOrder,
  lockOrder,
  markOrderPaid,
  markOrderPaymentFailed,
  markOrderRefundDue,
} from '../../storage_impl/orders.js';
import { recordPaymentEvent } from '../../storage_impl/payment_events.js';
import type { AppState } from '../routes/app.js';
import { applyTransition } from './orders.js';
import { generateId, type OrderId } from '../../common_utils/id_type.js';

export type WebhookOutcome = 'processed' | 'duplicate';

export async function handleEvent(
  state: Pick<AppState, 'store' | 'conf'>,
  event: IncomingWebhookEvent,
): Promise<WebhookOutcome> {
  const orderId = event.data.order_id;
  const outcome = await state.store.transaction(async (tx): Promise<WebhookOutcome> => {
    const fresh = await recordPaymentEvent(tx, {
      id: event.id,
      type: event.type,
      orderId,
      amount: event.data.amount,
      payload: event,
    });
    if (fresh && event.type === 'payment.failed') await markOrderPaymentFailed(tx, orderId);
    else if (fresh && event.type === 'payment.succeeded') await recordSuccess(tx, event);
    return fresh ? 'processed' : 'duplicate';
  });
  // A repeated event id never has a second effect. Whether the sender is told "already done" or refused is configuration.
  if (outcome === 'duplicate' && state.conf.WEBHOOK_DUPLICATE_STATUS === 409) {
    throw new ApiErrorResponse('DUPLICATE_EVENT', 'This event id was already processed', []);
  }
  return outcome;
}

async function recordSuccess(tx: Transaction, event: IncomingWebhookEvent): Promise<void> {
  const orderId = event.data.order_id;
  const order = await lockOrder(tx, orderId);
  // throwing rolls back the event row too, so the provider's retry is processed once the order exists
  if (!order) throw new ApiErrorResponse('ORDER_NOT_FOUND', 'Order not found', []);
  const meta = { event_id: event.id, amount: event.data.amount };

  if (order.status === 'CANCELLED') {
    // the order stays cancelled and is never marked paid: the money is owed back
    await markOrderRefundDue(tx, orderId);
    await insertOrderEvent(tx, {
      orderId,
      type: 'payment',
      actor: SYSTEM,
      meta: { ...meta, outcome: 'payment_after_cancel' },
    });
  } else {
    // The provider's "succeeded" is the whole condition for accepting. The amount is kept for audit and not
    // compared with the total: its unit is not specified.
    const paid = order.paymentStatus === 'paid' ? order : await markOrderPaid(tx, orderId);
    await insertOrderEvent(tx, { orderId, type: 'payment', actor: SYSTEM, meta });
    if (paid.status === 'PLACED') await applyTransition(tx, paid, 'ACCEPTED', SYSTEM);
  }
}

export async function mockSuccessEvent(
  state: Pick<AppState, 'store'>,
  orderId: OrderId,
  actor: UserActor,
): Promise<IncomingWebhookEvent> {
  const order = await findOrder(state.store.conn, orderId);
  if (!order || (actor.role !== 'admin' && order.customerId !== actor.id)) {
    throw new ApiErrorResponse('ORDER_NOT_FOUND', 'Order not found', []);
  }
  return { id: generateId('evt'), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } };
}
