import type { FastifyBaseLogger } from 'fastify';
import { pino } from 'pino';
import { makeRelay, type OutboxRelay } from '../../drainer/relay.js';
import { RedisConnectionPool } from '../../redis_interface/index.js';
import { makeQueue, type DispatchQueue } from '../../scheduler/queue.js';
import { connectStore, type Store } from '../../storage_impl/database/store.js';
import { makeRiderLocationStore, type RiderLocationStore } from '../../storage_impl/redis/rider_locations.js';
import type { Settings } from '../configs/settings.js';
import { makeLlm, type SupportLlm } from '../core/support/llm.js';
import { makeHub, type TrackingHub } from '../core/tracking/hub.js';
import { createJwtCodec, type JwtCodec } from '../services/jwt.js';

const REDIS_KEY_PREFIX = 'tomato';
const REDACTED = ['req.headers.authorization', 'req.headers["x-signature"]', 'req.headers["x-eval-token"]'];

// Everything routes, core and workflows may depend on. Functions declare the slice they need with Pick<AppState, ...>.
export interface AppState {
  readonly conf: Settings;
  readonly store: Store;
  readonly redis: RedisConnectionPool;
  readonly queue: DispatchQueue;
  readonly log: FastifyBaseLogger;
  readonly jwt: JwtCodec;
  readonly locations: RiderLocationStore;
  readonly relay: OutboxRelay;
  readonly hub: TrackingHub;
  readonly llm: SupportLlm | null;
}

export interface OwnedAppState extends AppState {
  close(): Promise<void>;
}

// Composition root: the only place that constructs dependencies. Nothing else holds module-level state.
export async function buildAppState(conf: Settings): Promise<OwnedAppState> {
  const log: FastifyBaseLogger = pino({ level: conf.LOG_LEVEL, redact: REDACTED });
  const store = connectStore(conf);
  const redis = await RedisConnectionPool.new({ url: conf.REDIS_URL.expose(), keyPrefix: REDIS_KEY_PREFIX }, (err) =>
    log.error({ err }, 'redis_error'),
  );
  const queue = makeQueue(redis.createClient());
  const locations = makeRiderLocationStore(redis, conf);
  const relay = makeRelay({ store, redis, queue, log });
  store.onOutboxCommit(relay.nudge);

  return {
    conf,
    store,
    redis,
    queue,
    log,
    jwt: createJwtCodec(conf),
    locations,
    relay,
    hub: makeHub({ conf, store, redis, locations, log }),
    llm: makeLlm(conf, log),
    async close() {
      await relay.stop();
      await queue.close();
      redis.close();
      await store.close();
    },
  };
}
