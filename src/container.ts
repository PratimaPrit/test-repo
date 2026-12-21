import type { FastifyBaseLogger } from 'fastify';
import { pino } from 'pino';
import type { Config } from './config.js';
import { connectDb, type Db } from './db/client.js';
import { makeQueue, type DispatchQueue } from './modules/dispatch/queue.js';
import { makeRelay, type OutboxRelay } from './modules/outbox/relay.js';
import { makeLocationStore, type LocationStore } from './modules/riders/locationStore.js';
import { makeLlm, type SupportLlm } from './modules/support/llm.js';
import { makeHub, type TrackingHub } from './modules/tracking/hub.js';
import { connectRedis, whenReady, type Redis } from './redis/client.js';

// Everything a module may depend on. Modules declare the slice they need with Pick<Deps, ...>.
export interface Deps {
  readonly config: Config;
  readonly db: Db;
  readonly redis: Redis;
  readonly sub: Redis;
  readonly queue: DispatchQueue;
  readonly log: FastifyBaseLogger;
  readonly locations: LocationStore;
  readonly relay: OutboxRelay;
  readonly hub: TrackingHub;
  readonly llm: SupportLlm | null;
}

export interface Container extends Deps {
  close(): Promise<void>;
}

const REDACTED = ['req.headers.authorization', 'req.headers["x-signature"]', 'req.headers["x-eval-token"]'];

// Composition root: the only place that constructs dependencies. Nothing else holds module-level state.
export async function buildContainer(config: Config): Promise<Container> {
  const log: FastifyBaseLogger = pino({ level: config.LOG_LEVEL, redact: REDACTED });
  const db = connectDb(config);
  const { redis, sub, bull } = connectRedis(config.REDIS_URL);
  for (const connection of [redis, sub, bull]) connection.on('error', (err) => log.error({ err }, 'redis_error'));
  await whenReady(redis);

  const queue = makeQueue(bull);
  const locations = makeLocationStore(redis, config);
  const relay = makeRelay({ db, redis, queue, log });
  db.onOutboxCommit(relay.nudge);
  const hub = makeHub({ db, sub, locations, log });

  return {
    config,
    db,
    redis,
    sub,
    queue,
    log,
    locations,
    relay,
    hub,
    llm: makeLlm(config, log),
    async close() {
      await relay.stop();
      await queue.close();
      for (const connection of [redis, sub, bull]) connection.disconnect();
      await db.close();
    },
  };
}
