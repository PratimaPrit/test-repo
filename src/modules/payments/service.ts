import { randomUUID } from 'node:crypto';
import type { Deps } from '../../container.js';
import { insertOrderEvent } from '../../db/query/orderEvents.js';
import { findOrder, lockOrder, markOrderPaid, markOrderPaymentFailed } from '../../db/query/orders.js';
import { recordPaymentEvent } from '../../db/query/paymentEvents.js';
import { SYSTEM, type UserActor } from '../../shared/actor.js';
import { AppError } from '../../shared/errors.js';
import { applyTransition } from '../orders/service.js';
import type { WebhookEvent } from './schemas.js';

export type WebhookOutcome = 'processed' | 'duplicate';

export function handleEvent(deps: Pick<Deps, 'db'>, event: WebhookEvent): Promise<WebhookOutcome> {
  const orderId = event.data.order_id;
  return deps.db.tx(async (tx) => {
    const fresh = await recordPaymentEvent(tx, {
      id: event.id,
      type: event.type,
      orderId,
      amount: event.data.amount,
      payload: event,
    });
    if (!fresh) return 'duplicate';

    if (event.type === 'payment.succeeded') {
      const order = await lockOrder(tx, orderId);
      // throwing rolls back the event row too, so the provider's retry is processed once the order exists
      if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found');
      const paid = order.paymentStatus === 'paid' ? order : await markOrderPaid(tx, orderId);
      await insertOrderEvent(tx, { orderId, type: 'payment', actor: SYSTEM, meta: { event_id: event.id, amount: event.data.amount } });
      if (paid.status === 'PLACED') await applyTransition(tx, paid, 'ACCEPTED', SYSTEM);
    } else if (event.type === 'payment.failed') {
      await markOrderPaymentFailed(tx, orderId);
    }
    return 'processed';
  });
}

export async function mockSuccessEvent(deps: Pick<Deps, 'db'>, orderId: string, actor: UserActor): Promise<WebhookEvent> {
  const order = await findOrder(deps.db.orm, orderId);
  if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found');
  if (actor.role !== 'admin' && order.customerId !== actor.id) {
    throw new AppError('FORBIDDEN', 'Only the customer who placed the order can pay for it');
  }
  return { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } };
}
