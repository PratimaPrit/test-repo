import { Redis, type RedisOptions } from 'ioredis';

export type { Redis };

export function makeRedis(url: string, options: RedisOptions = {}): Redis {
  const target = new URL(url);
  // Railway's private network is IPv6-only; family=0 lets the resolver return either stack
  if (!target.searchParams.has('family')) target.searchParams.set('family', '0');
  return new Redis(target.toString(), { maxRetriesPerRequest: null, ...options });
}

export interface RedisConnections {
  redis: Redis;
  sub: Redis;
  bull: Redis;
}

export function connectRedis(url: string): RedisConnections {
  return {
    // commands fail fast while disconnected so callers (rate limiter, pings) degrade instead of hanging
    redis: makeRedis(url, { enableOfflineQueue: false }),
    sub: makeRedis(url),
    bull: makeRedis(url),
  };
}

export function whenReady(connection: Redis, timeoutMs = 10_000): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (connection.status === 'ready') resolve();
  const timer = setTimeout(() => reject(new Error('Redis connection timed out')), timeoutMs);
  connection.once('ready', resolve);
  return promise.finally(() => clearTimeout(timer));
}
