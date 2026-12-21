import type { FastifyBaseLogger } from 'fastify';
import { startLoop, type Loop } from '../common_utils/loop.js';
import type { OutboxMessage } from '../domain_models/outbox.js';
import type { RedisConnectionPool } from '../redis_interface/index.js';
import type { DispatchQueue } from '../scheduler/queue.js';
import type { Store } from '../storage_impl/database/store.js';
import { claimOutboxBatch } from '../storage_impl/outbox.js';
import { publishOrderSignal } from '../storage_impl/redis/pub_sub.js';

const BATCH = 200;
const POLL_MS = 250;

export interface OutboxRelay {
  start(): void;
  stop(): Promise<void>;
  nudge(): void;
  drain(): Promise<void>;
}

export interface RelayDeps {
  store: Store;
  redis: RedisConnectionPool;
  queue: DispatchQueue;
  log: FastifyBaseLogger;
}

// Drains the transactional outbox into the job queue and the pub/sub channels.
export function makeRelay({ store, redis, queue, log }: RelayDeps): OutboxRelay {
  let loop: Loop | undefined;
  let running: Promise<void> | undefined;
  let again = false;

  async function publish(message: OutboxMessage): Promise<void> {
    switch (message.topic) {
      case 'dispatch.requested':
        return queue.requestDispatch(message.payload.order_id);
      case 'offer.expire':
        return queue.scheduleExpiry(message.payload.offer_id, message.payload.order_id, message.delayMs);
      case 'order.event':
        return publishOrderSignal(redis, message.payload.order_id, message.payload.type);
    }
  }

  // Rows are deleted in the same transaction that publishes them: a failed publish rolls the delete back
  // and the batch is retried, so delivery is at-least-once and consumers must be idempotent.
  // This is the one transaction that bypasses Store.transaction: it writes no outbox rows and must not nudge itself.
  async function drainOnce(): Promise<number> {
    return store.conn.transaction(async (tx) => {
      const batch = await claimOutboxBatch(tx, BATCH);
      for (const message of batch) await publish(message);
      return batch.length;
    });
  }

  async function drainAll(): Promise<void> {
    do {
      again = false;
      while ((await drainOnce()) === BATCH);
    } while (again);
  }

  function drain(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = drainAll().finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    start() {
      loop ??= startLoop('outbox-relay', POLL_MS, log, drain);
    },
    async stop() {
      loop?.stop();
      loop = undefined;
      await running?.catch(() => {});
    },
    nudge() {
      drain().catch((err: unknown) => log.error({ err }, 'outbox_drain_failed'));
    },
    drain,
  };
}
