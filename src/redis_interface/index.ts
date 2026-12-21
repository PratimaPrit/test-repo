import { Redis, type RedisOptions } from 'ioredis';
import { RedisCommands } from './commands.js';
import { DEFAULT_CONNECT_TIMEOUT_MS } from './constant.js';
import { RedisError } from './errors.js';
import type { PubSubMessage, RedisSettings } from './types.js';

export { RedisPipeline } from './commands.js';
export { RedisError, type RedisErrorKind } from './errors.js';
export type { GeoMember, GeoSearchEntry, PubSubMessage, RedisSettings, ScoreBound } from './types.js';
export type { Redis as RedisClient };

function connect(url: string, options: RedisOptions = {}): Redis {
  let target: URL;
  try {
    target = new URL(url);
  } catch (cause) {
    throw new RedisError('InvalidConfiguration', cause);
  }
  // Railway's private network is IPv6-only; family=0 lets the resolver return either stack
  if (!target.searchParams.has('family')) target.searchParams.set('family', '0');
  return new Redis(target.toString(), { maxRetriesPerRequest: null, ...options });
}

function whenReady(client: Redis): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (client.status === 'ready') resolve();
  const timer = setTimeout(() => reject(new RedisError('RedisConnectionError')), DEFAULT_CONNECT_TIMEOUT_MS);
  client.once('ready', resolve);
  return promise.finally(() => clearTimeout(timer));
}

// A dedicated connection for pattern subscriptions: a subscribed connection cannot run other commands.
export class SubscriberClient {
  constructor(private readonly client: Redis) {}

  async psubscribe(...patterns: string[]): Promise<void> {
    await this.client.psubscribe(...patterns).catch((cause: unknown) => {
      throw new RedisError('SubscribeError', cause);
    });
  }

  async punsubscribe(...patterns: string[]): Promise<void> {
    await this.client.punsubscribe(...patterns).catch((cause: unknown) => {
      throw new RedisError('SubscribeError', cause);
    });
  }

  // returns the function that removes the listener
  onMessage(listener: (message: PubSubMessage) => void): () => void {
    const handler = (_pattern: string, channel: string, value: string) => listener({ channel, value });
    this.client.on('pmessage', handler);
    return () => void this.client.off('pmessage', handler);
  }
}

export class RedisConnectionPool extends RedisCommands {
  readonly subscriber: SubscriberClient;
  isRedisAvailable = false;
  private readonly owned: Redis[];

  private constructor(
    // public for the libraries that need the driver itself (rate limiter); application code uses the commands
    readonly pool: Redis,
    subscriberClient: Redis,
    private readonly settings: RedisSettings,
    private readonly onError: (err: Error) => void,
  ) {
    super();
    this.subscriber = new SubscriberClient(subscriberClient);
    this.owned = [pool, subscriberClient];
    for (const client of this.owned) client.on('error', onError);
    pool.on('ready', () => (this.isRedisAvailable = true));
    pool.on('close', () => (this.isRedisAvailable = false));
  }

  static async new(settings: RedisSettings, onError: (err: Error) => void): Promise<RedisConnectionPool> {
    // commands fail fast while disconnected, so callers (rate limiter, pings) degrade instead of hanging
    const pool = connect(settings.url, { enableOfflineQueue: false });
    const connection = new RedisConnectionPool(pool, connect(settings.url), settings, onError);
    await whenReady(pool);
    return connection;
  }

  addPrefix(key: string): string {
    return `${this.settings.keyPrefix}:${key}`;
  }

  // A further connection owned by this pool, for a consumer that blocks on its own connection (the job queue).
  createClient(): Redis {
    const client = connect(this.settings.url);
    client.on('error', this.onError);
    this.owned.push(client);
    return client;
  }

  close(): void {
    for (const client of this.owned) client.disconnect();
  }
}
