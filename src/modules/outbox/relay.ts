import type { Deps } from '../../container.js';
import { claimOutboxBatch } from '../../db/query/outbox.js';
import type { OutboxMessage } from '../../db/schema/index.js';
import { orderChannel, type OrderSignalMessage } from '../../redis/channels.js';
import { startLoop, type Loop } from '../../shared/loop.js';

const BATCH = 200;
const POLL_MS = 250;

export interface OutboxRelay {
  start(): void;
  stop(): Promise<void>;
  nudge(): void;
  drain(): Promise<void>;
}

type RelayDeps = Pick<Deps, 'db' | 'redis' | 'queue' | 'log'>;

export function makeRelay(deps: RelayDeps): OutboxRelay {
  let loop: Loop | undefined;
  let running: Promise<void> | undefined;
  let again = false;

  async function publish(message: OutboxMessage): Promise<void> {
    switch (message.topic) {
      case 'dispatch.requested':
        return deps.queue.requestDispatch(message.payload.order_id);
      case 'offer.expire':
        return deps.queue.scheduleExpiry(message.payload.offer_id, message.payload.order_id, message.delayMs);
      case 'order.event': {
        const signal: OrderSignalMessage = { type: message.payload.type };
        await deps.redis.publish(orderChannel(message.payload.order_id), JSON.stringify(signal));
        return;
      }
    }
  }

  // Rows are deleted in the same transaction that publishes them: a failed publish rolls the delete back
  // and the batch is retried, so delivery is at-least-once and consumers must be idempotent.
  async function drainOnce(): Promise<number> {
    return deps.db.orm.transaction(async (tx) => {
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
      loop ??= startLoop('outbox-relay', POLL_MS, deps.log, drain);
    },
    async stop() {
      loop?.stop();
      loop = undefined;
      await running?.catch(() => {});
    },
    nudge() {
      drain().catch((err: unknown) => deps.log.error({ err }, 'outbox_drain_failed'));
    },
    drain,
  };
}
