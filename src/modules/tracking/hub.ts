import type { Deps } from '../../container.js';
import { findOrder } from '../../db/query/orders.js';
import type { OrderRow } from '../../db/schema/index.js';
import { ORDER_PATTERN, RIDER_PATTERN, type OrderSignalMessage, type RiderLocationMessage } from '../../redis/channels.js';
import { TERMINAL_STATUSES, type TrackEventType } from '../../shared/enums.js';
import type { Point } from '../../shared/geo.js';
import { etaAt } from '../orders/serialize.js';
import { trackingContext } from '../orders/service.js';
import { estimate } from './eta.js';
import type { TrackEvent } from './schemas.js';

// `final` is true for the last event of a finished order; the stream should end after it.
export type Listener = (event: TrackEvent, final: boolean) => void;

export interface TrackingHub {
  start(): Promise<void>;
  stop(): Promise<void>;
  subscribe(orderId: string, listener: Listener): () => void;
  snapshot(orderId: string): Promise<TrackEvent | undefined>;
  readonly streams: number;
}

interface Loaded {
  order: OrderRow;
  siblings: OrderRow[];
  riderPos: Point | null;
}

interface Entry {
  listeners: Set<Listener>;
  state?: Loaded;
  // serializes reloads and emits for one order so events leave in the order they were applied
  tail: Promise<unknown>;
}

type HubDeps = Pick<Deps, 'db' | 'sub' | 'locations' | 'log'>;

const isTerminal = (order: OrderRow) => TERMINAL_STATUSES.includes(order.status);

function toEvent(type: TrackEventType, { order, siblings, riderPos }: Loaded): TrackEvent {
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

export function makeHub(deps: HubDeps): TrackingHub {
  const entries = new Map<string, Entry>();
  const ordersByRider = new Map<string, Set<string>>();
  let streams = 0;

  function reindex(orderId: string, before: string | null | undefined, after: string | null) {
    if (before === after) return;
    if (before) ordersByRider.get(before)?.delete(orderId);
    if (after) ordersByRider.set(after, (ordersByRider.get(after) ?? new Set()).add(orderId));
  }

  // Messages are only notifications: state is always re-read, so duplicates and reordering are harmless.
  async function reload(orderId: string, entry: Entry): Promise<Loaded | undefined> {
    const order = await findOrder(deps.db.orm, orderId);
    if (!order) return undefined;
    const context = await trackingContext(deps, order);
    reindex(orderId, entry.state?.order.riderId, isTerminal(order) ? null : order.riderId);
    entry.state = { order, ...context };
    return entry.state;
  }

  function enqueue<T>(entry: Entry, task: () => Promise<T>): Promise<T> {
    const run = entry.tail.then(task);
    entry.tail = run.catch((err: unknown) => deps.log.error({ err }, 'tracking_update_failed'));
    return run;
  }

  function emit(entry: Entry, event: TrackEvent, final: boolean) {
    for (const listener of entry.listeners) listener(event, final);
  }

  function onOrderSignal(orderId: string, signal: OrderSignalMessage) {
    const entry = entries.get(orderId);
    if (!entry) return;
    void enqueue(entry, async () => {
      const state = await reload(orderId, entry);
      if (state) emit(entry, toEvent(signal.type, state), isTerminal(state.order));
    });
  }

  function onRiderLocation(riderId: string, at: RiderLocationMessage) {
    for (const orderId of ordersByRider.get(riderId) ?? []) {
      const entry = entries.get(orderId);
      if (!entry?.state) continue;
      entry.state.riderPos = { lat: at.lat, lng: at.lng };
      emit(entry, toEvent('location', entry.state), false);
    }
  }

  function onMessage(_pattern: string, channel: string, message: string) {
    const [kind, id] = channel.split(':');
    if (kind === 'order') onOrderSignal(id, JSON.parse(message) as OrderSignalMessage);
    else onRiderLocation(id, JSON.parse(message) as RiderLocationMessage);
  }

  return {
    async start() {
      deps.sub.on('pmessage', onMessage);
      await deps.sub.psubscribe(ORDER_PATTERN, RIDER_PATTERN);
    },

    async stop() {
      deps.sub.off('pmessage', onMessage);
      await deps.sub.punsubscribe(ORDER_PATTERN, RIDER_PATTERN);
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
        reindex(orderId, entry.state?.order.riderId, null);
      };
    },

    // Call after subscribe(): queued behind any signal already in flight, so nothing is missed in between.
    snapshot(orderId) {
      const entry = entries.get(orderId);
      if (!entry) return Promise.resolve(undefined);
      return enqueue(entry, async () => {
        const state = await reload(orderId, entry);
        return state && toEvent('snapshot', state);
      });
    },

    get streams() {
      return streams;
    },
  };
}
