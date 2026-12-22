import type { TrackingEvent } from '../../../api_models/tracking.js';
import { isInTerminalState, type TrackEventType } from '../../../common_enums/enums.js';
import { startLoop, type Loop } from '../../../common_utils/loop.js';
import type { Order } from '../../../domain_models/order.js';
import { findOrder, findOrderVersions } from '../../../storage_impl/orders.js';
import { subscribeTracking } from '../../../storage_impl/redis/pub_sub.js';
import type { RiderPosition } from '../../../storage_impl/redis/rider_locations.js';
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
  // the last known position with the time of that ping; it stops counting once the rider has been silent too long
  riderPos: RiderPosition | null;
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

function toEvent(type: TrackEventType, { order, siblings, riderPos }: Loaded, offlineAfterMs: number): TrackingEvent {
  const now = Date.now();
  // the rule a fresh read applies: a rider silent for this long is offline and has no known position
  const at = riderPos !== null && now - riderPos.ts <= offlineAfterMs ? riderPos : null;
  const etaSeconds = estimate(order, at, siblings, now);
  return {
    type,
    order_id: order.id,
    status: order.status,
    rider_id: order.riderId,
    rider_location: at && { lat: at.lat, lng: at.lng },
    eta_seconds: etaSeconds,
    eta_minutes: etaSeconds === null ? null : Math.ceil(etaSeconds / 60),
    eta_at: etaAt(etaSeconds),
    ts: new Date(now).toISOString(),
  };
}

export function makeHub(state: HubState): TrackingHub {
  const entries = new Map<OrderId, Entry>();
  const ordersByRider = new Map<RiderId, Set<OrderId>>();
  let streams = 0;
  let unsubscribe: (() => Promise<void>) | undefined;
  let refresh: Loop | undefined;
  const offlineAfterMs = state.conf.RIDER_OFFLINE_AFTER_MS;

  function reindex(orderId: OrderId, before: RiderId | null | undefined, after: RiderId | null) {
    if (before !== after) {
      if (before) ordersByRider.get(before)?.delete(orderId);
      if (after) ordersByRider.set(after, (ordersByRider.get(after) ?? new Set()).add(orderId));
    }
  }

  // Messages are only notifications: state is always re-read, so duplicates and reordering are harmless.
  async function reload(orderId: OrderId, entry: Entry): Promise<Loaded | undefined> {
    const order = await findOrder(state.store.conn, orderId);
    if (order) {
      const loaded = { order, ...(await trackingContext(state, order)) };
      reindex(orderId, entry.loaded?.order.riderId, isInTerminalState(order.status) ? null : order.riderId);
      entry.loaded = loaded;
      return loaded;
    } else {
      return undefined;
    }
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

  // The reload a lost notification would have caused; the frame is named after what turned out to have changed.
  async function catchUp(orderId: OrderId, entry: Entry) {
    const before = entry.loaded?.order;
    const loaded = await reload(orderId, entry);
    if (loaded) {
      const type =
        before?.status !== loaded.order.status
          ? 'status'
          : before.riderId !== loaded.order.riderId
            ? 'assignment'
            : 'eta';
      emit(entry, toEvent(type, loaded, offlineAfterMs), isInTerminalState(loaded.order.status));
    }
  }

  // While an order waits (kitchen, silent rider) nothing else is sent, yet its ETA still moves with the clock, so every
  // tracked order gets a frame; it is also the stream's keep-alive. A notification can be lost (Redis restart, dropped
  // subscription), so the same pass compares each held order with the database, in one query, and reloads the ones
  // that have moved on. A stream is therefore never wrong for longer than one refresh interval.
  async function refreshAll() {
    const tracked = [...entries.keys()];
    const versions = tracked.length === 0 ? [] : await findOrderVersions(state.store.conn, tracked);
    for (const stored of versions) {
      // read after the query: a reload that finished meanwhile is newer than `stored`, and is then simply reloaded again
      const entry = entries.get(stored.id);
      const held = entry?.loaded;
      if (entry && held) {
        const moved =
          stored.status !== held.order.status ||
          stored.riderId !== held.order.riderId ||
          stored.updatedAt.getTime() !== held.order.updatedAt.getTime();
        if (moved) void enqueue(entry, () => catchUp(stored.id, entry));
        else emit(entry, toEvent('eta', held, offlineAfterMs), false);
      }
    }
  }

  return {
    async start() {
      unsubscribe = await subscribeTracking(state.redis.subscriber, {
        onOrderSignal(orderId, signal) {
          const entry = entries.get(orderId);
          if (entry) {
            void enqueue(entry, async () => {
              const loaded = await reload(orderId, entry);
              if (loaded)
                emit(entry, toEvent(signal.type, loaded, offlineAfterMs), isInTerminalState(loaded.order.status));
            });
          }
        },
        onRiderLocation(riderId, at) {
          for (const orderId of ordersByRider.get(riderId) ?? []) {
            const entry = entries.get(orderId);
            if (entry?.loaded) {
              entry.loaded.riderPos = at;
              const event = toEvent('location', entry.loaded, offlineAfterMs);
              const jumped =
                event.eta_seconds !== null && entry.lastEta != null && event.eta_seconds > entry.lastEta + ETA_JUMP_S;
              if (jumped) {
                // A ping travels faster than a status change, so it can be measured against a status that is already
                // out of date. Before telling anyone their delivery got later, the order is read again.
                void enqueue(entry, async () => {
                  const loaded = await reload(orderId, entry);
                  if (loaded)
                    emit(entry, toEvent('location', loaded, offlineAfterMs), isInTerminalState(loaded.order.status));
                });
              } else {
                emit(entry, event, false);
              }
            }
          }
        },
      });
      refresh = startLoop('tracking-refresh', state.conf.TRACK_REFRESH_MS, state.log, refreshAll);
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
        if (entry.listeners.delete(listener)) {
          streams -= 1;
          if (entry.listeners.size === 0) {
            entries.delete(orderId);
            reindex(orderId, entry.loaded?.order.riderId, null);
          }
        }
      };
    },

    // Call after subscribe(): queued behind any signal already in flight, so nothing is missed in between.
    snapshot(orderId) {
      const entry = entries.get(orderId);
      return entry
        ? enqueue(entry, async () => {
            const loaded = await reload(orderId, entry);
            return loaded && toEvent('snapshot', loaded, offlineAfterMs);
          })
        : Promise.resolve(undefined);
    },

    get streams() {
      return streams;
    },
  };
}
