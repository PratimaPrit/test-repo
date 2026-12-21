import type { TrackingEvent } from '../../../api_models/tracking.js';
import { isInTerminalState, type TrackEventType } from '../../../common_enums/enums.js';
import type { Point } from '../../../common_utils/geo.js';
import { startLoop, type Loop } from '../../../common_utils/loop.js';
import type { Order } from '../../../domain_models/order.js';
import { findOrder } from '../../../storage_impl/orders.js';
import { subscribeTracking } from '../../../storage_impl/redis/pub_sub.js';
import type { AppState } from '../../routes/app.js';
import { etaAt } from '../../types/transformers.js';
import { trackingContext } from '../orders.js';
import { estimate } from './eta.js';
import type { OrderId, RiderId } from '../../../common_utils/id_type.js';

// `final` is true for the last event of a finished order; the stream should end after it.
export type Listener = (event: TrackingEvent, final: boolean) => void;

export interface TrackingHub {
  start(): Promise<void>;
  stop(): Promise<void>;
  subscribe(orderId: OrderId, listener: Listener): () => void;
  snapshot(orderId: OrderId): Promise<TrackingEvent | undefined>;
  readonly streams: number;
}

interface Loaded {
  order: Order;
  siblings: Order[];
  riderPos: Point | null;
}

// A rise this large between two frames is not GPS noise: either the rider really turned away, or the order moved on
// (picked up, delivered) and the notification has not reached this process yet.
const ETA_JUMP_S = 60;

interface Entry {
  listeners: Set<Listener>;
  loaded?: Loaded;
  // the ETA in the last frame sent for this order
  lastEta?: number | null;
  // serializes reloads and emits for one order so events leave in the order they were applied
  tail: Promise<unknown>;
}

type HubState = Pick<AppState, 'conf' | 'store' | 'redis' | 'locations' | 'log'>;

function toEvent(type: TrackEventType, { order, siblings, riderPos }: Loaded): TrackingEvent {
  const etaSeconds = estimate(order, riderPos, siblings, Date.now());
  return {
    type,
    order_id: order.id,
    status: order.status,
    rider_id: order.riderId,
    rider_location: riderPos && { lat: riderPos.lat, lng: riderPos.lng },
    eta_seconds: etaSeconds,
    eta_minutes: etaSeconds === null ? null : Math.ceil(etaSeconds / 60),
    eta_at: etaAt(etaSeconds),
    ts: new Date().toISOString(),
  };
}

export function makeHub(state: HubState): TrackingHub {
  const entries = new Map<OrderId, Entry>();
  const ordersByRider = new Map<RiderId, Set<OrderId>>();
  let streams = 0;
  let unsubscribe: (() => Promise<void>) | undefined;
  let refresh: Loop | undefined;

  function reindex(orderId: OrderId, before: RiderId | null | undefined, after: RiderId | null) {
    if (before === after) return;
    if (before) ordersByRider.get(before)?.delete(orderId);
    if (after) ordersByRider.set(after, (ordersByRider.get(after) ?? new Set()).add(orderId));
  }

  // Messages are only notifications: state is always re-read, so duplicates and reordering are harmless.
  async function reload(orderId: OrderId, entry: Entry): Promise<Loaded | undefined> {
    const order = await findOrder(state.store.conn, orderId);
    if (!order) return undefined;
    const context = await trackingContext(state, order);
    reindex(orderId, entry.loaded?.order.riderId, isInTerminalState(order.status) ? null : order.riderId);
    entry.loaded = { order, ...context };
    return entry.loaded;
  }

  function enqueue<T>(entry: Entry, task: () => Promise<T>): Promise<T> {
    const run = entry.tail.then(task);
    entry.tail = run.catch((err: unknown) => state.log.error({ err }, 'tracking_update_failed'));
    return run;
  }

  function emit(entry: Entry, event: TrackingEvent, final: boolean) {
    entry.lastEta = event.eta_seconds;
    for (const listener of entry.listeners) listener(event, final);
  }

  return {
    async start() {
      unsubscribe = await subscribeTracking(state.redis.subscriber, {
        onOrderSignal(orderId, signal) {
          const entry = entries.get(orderId);
          if (!entry) return;
          void enqueue(entry, async () => {
            const loaded = await reload(orderId, entry);
            if (loaded) emit(entry, toEvent(signal.type, loaded), isInTerminalState(loaded.order.status));
          });
        },
        onRiderLocation(riderId, at) {
          for (const orderId of ordersByRider.get(riderId) ?? []) {
            const entry = entries.get(orderId);
            if (!entry?.loaded) continue;
            entry.loaded.riderPos = { lat: at.lat, lng: at.lng };
            const event = toEvent('location', entry.loaded);
            const jumped = event.eta_seconds !== null && entry.lastEta != null && event.eta_seconds > entry.lastEta + ETA_JUMP_S;
            if (!jumped) {
              emit(entry, event, false);
              continue;
            }
            // A ping travels faster than a status change, so it can be measured against a status that is already
            // out of date. Before telling anyone their delivery got later, the order is read again.
            void enqueue(entry, async () => {
              const loaded = await reload(orderId, entry);
              if (loaded) emit(entry, toEvent('location', loaded), isInTerminalState(loaded.order.status));
            });
          }
        },
      });
      // While an order waits (kitchen, silent rider) nothing else is sent, yet its ETA still moves with the clock.
      // The refresh is computed from the state already held, so it costs no query; it is also the stream's keep-alive.
      refresh = startLoop('tracking-refresh', state.conf.TRACK_REFRESH_MS, state.log, async () => {
        for (const entry of entries.values()) if (entry.loaded) emit(entry, toEvent('eta', entry.loaded), false);
      });
    },

    async stop() {
      refresh?.stop();
      refresh = undefined;
      await unsubscribe?.();
      unsubscribe = undefined;
    },

    subscribe(orderId, listener) {
      const entry = entries.get(orderId) ?? { listeners: new Set(), tail: Promise.resolve() };
      entries.set(orderId, entry);
      entry.listeners.add(listener);
      streams += 1;
      return () => {
        if (!entry.listeners.delete(listener)) return;
        streams -= 1;
        if (entry.listeners.size > 0) return;
        entries.delete(orderId);
        reindex(orderId, entry.loaded?.order.riderId, null);
      };
    },

    // Call after subscribe(): queued behind any signal already in flight, so nothing is missed in between.
    snapshot(orderId) {
      const entry = entries.get(orderId);
      if (!entry) return Promise.resolve(undefined);
      return enqueue(entry, async () => {
        const loaded = await reload(orderId, entry);
        return loaded && toEvent('snapshot', loaded);
      });
    },

    get streams() {
      return streams;
    },
  };
}
