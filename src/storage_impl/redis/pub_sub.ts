import type { TrackSignal } from '../../common_enums/enums.js';
import type { Point } from '../../common_utils/geo.js';
import type { RedisConnectionPool, SubscriberClient } from '../../redis_interface/index.js';
import type { OrderId, RiderId } from '../../common_utils/id_type.js';

const ORDER_PATTERN = 'order:*';
const RIDER_PATTERN = 'rider:*:loc';

const orderChannel = (orderId: OrderId) => `order:${orderId}`;
export const riderChannel = (riderId: RiderId) => `rider:${riderId}:loc`;

export interface OrderSignalMessage {
  type: TrackSignal;
}

export interface RiderLocationMessage extends Point {
  ts: number;
}

export interface TrackingListener {
  onOrderSignal(orderId: OrderId, signal: OrderSignalMessage): void;
  onRiderLocation(riderId: RiderId, at: RiderLocationMessage): void;
}

// A signal carries no state: subscribers re-read the order, so duplicates and reordering are harmless.
export function publishOrderSignal(redis: RedisConnectionPool, orderId: OrderId, type: TrackSignal): Promise<void> {
  const signal: OrderSignalMessage = { type };
  return redis.serializeAndPublish(orderChannel(orderId), signal);
}

// Routes both tracking channels to typed callbacks; resolves to the function that stops the subscription.
export async function subscribeTracking(
  subscriber: SubscriberClient,
  listener: TrackingListener,
): Promise<() => Promise<void>> {
  const removeListener = subscriber.onMessage(({ channel, value }) => {
    // both channel families are published only by this module's writers, so the payload type follows the channel
    const [kind, id] = channel.split(':');
    if (kind === 'order') listener.onOrderSignal(id as OrderId, JSON.parse(value) as OrderSignalMessage);
    else listener.onRiderLocation(id as RiderId, JSON.parse(value) as RiderLocationMessage);
  });
  await subscriber.psubscribe(ORDER_PATTERN, RIDER_PATTERN);
  return async () => {
    removeListener();
    await subscriber.punsubscribe(ORDER_PATTERN, RIDER_PATTERN);
  };
}
