import type { ChainableCommander, Redis } from 'ioredis';
import type { Point } from '../common_utils/geo.js';
import {
  REDIS_ARG_ASC,
  REDIS_ARG_BYRADIUS,
  REDIS_ARG_COUNT,
  REDIS_ARG_EX,
  REDIS_ARG_FROMLONLAT,
  REDIS_ARG_WITHCOORD,
  REDIS_ARG_WITHDIST,
  REDIS_UNIT_METRES,
} from './constant.js';
import { RedisError, type RedisErrorKind } from './errors.js';
import type { GeoMember, GeoSearchEntry, ScoreBound } from './types.js';

type GeoSearchReply = [member: string, dist: string, coords: [lng: string, lat: string]][];

// Reads the members scored below ARGV[1] and removes them from both keys in one step. A script runs alone on the
// server, so a member re-scored by another client is either still fresh when read or re-added after the removal.
const TAKE_BELOW = `
local taken = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[1], 'LIMIT', 0, ARGV[2])
if #taken > 0 then
  redis.call('ZREM', KEYS[1], unpack(taken))
  redis.call('ZREM', KEYS[2], unpack(taken))
end
return taken`;

const failAs = (kind: RedisErrorKind) => (cause: unknown) => {
  throw new RedisError(kind, cause);
};

const geoArgs = (members: readonly GeoMember[]) =>
  members.flatMap(({ member, point }) => [point.lng, point.lat, member]);

function serialize(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (cause) {
    throw new RedisError('JsonSerializationFailed', cause);
  }
}

// Several commands in one round trip. Commands are queued in call order and sent by exec().
export class RedisPipeline {
  constructor(
    private readonly chain: ChainableCommander,
    private readonly addPrefix: (key: string) => string,
  ) {}

  geoAdd(key: string, members: readonly GeoMember[]): this {
    this.chain.geoadd(this.addPrefix(key), ...geoArgs(members));
    return this;
  }

  sortedSetAdd(key: string, score: number, member: string): this {
    this.chain.zadd(this.addPrefix(key), score, member);
    return this;
  }

  serializeAndPublish(channel: string, value: unknown): this {
    this.chain.publish(channel, serialize(value));
    return this;
  }

  async exec(): Promise<void> {
    const replies = await this.chain.exec().catch(failAs('PipelineFailed'));
    const failed = replies?.find(([err]) => err !== null);
    if (failed) throw new RedisError('PipelineFailed', failed[0]);
  }
}

// The typed command set. Application code calls these; the driver stays behind this class.
export abstract class RedisCommands {
  protected abstract readonly pool: Redis;
  abstract addPrefix(key: string): string;

  async ping(): Promise<void> {
    await this.pool.ping().catch(failAs('PingFailed'));
  }

  async serializeAndSetKeyWithExpiry(key: string, value: unknown, seconds: number): Promise<void> {
    await this.pool.set(this.addPrefix(key), serialize(value), REDIS_ARG_EX, seconds).catch(failAs('SetExFailed'));
  }

  // The caller names the type it stored under this key; undefined when the key is absent or expired.
  async getAndDeserializeKey<T>(key: string): Promise<T | undefined> {
    const raw = await this.pool.get(this.addPrefix(key)).catch(failAs('GetFailed'));
    try {
      return raw === null ? undefined : (JSON.parse(raw) as T);
    } catch (cause) {
      throw new RedisError('JsonDeserializationFailed', cause);
    }
  }

  async geoSearchByRadius(key: string, center: Point, radiusM: number, count: number): Promise<GeoSearchEntry[]> {
    const reply = (await this.pool
      .call(
        'GEOSEARCH',
        this.addPrefix(key),
        REDIS_ARG_FROMLONLAT,
        center.lng,
        center.lat,
        REDIS_ARG_BYRADIUS,
        radiusM,
        REDIS_UNIT_METRES,
        REDIS_ARG_ASC,
        REDIS_ARG_COUNT,
        count,
        REDIS_ARG_WITHDIST,
        REDIS_ARG_WITHCOORD,
      )
      .catch(failAs('GeoSearchFailed'))) as GeoSearchReply;
    return reply.map(([member, dist, [lng, lat]]) => ({
      member,
      distanceM: Number(dist),
      point: { lat: Number(lat), lng: Number(lng) },
    }));
  }

  async geoPosition(key: string, member: string): Promise<Point | undefined> {
    const [at] = await this.pool.geopos(this.addPrefix(key), member).catch(failAs('GeoPositionFailed'));
    return at ? { lat: Number(at[1]), lng: Number(at[0]) } : undefined;
  }

  async sortedSetScore(key: string, member: string): Promise<number | undefined> {
    const score = await this.pool.zscore(this.addPrefix(key), member).catch(failAs('SortedSetReadFailed'));
    return score === null ? undefined : Number(score);
  }

  async sortedSetScores(key: string, members: readonly string[]): Promise<(number | undefined)[]> {
    const scores = await this.pool.zmscore(this.addPrefix(key), ...members).catch(failAs('SortedSetReadFailed'));
    return scores.map((score) => (score === null ? undefined : Number(score)));
  }

  sortedSetCount(key: string, min: ScoreBound, max: ScoreBound): Promise<number> {
    return this.pool.zcount(this.addPrefix(key), min, max).catch(failAs('SortedSetReadFailed'));
  }

  // Removes up to `limit` members scored strictly below `below` from `key`, and the same members from the
  // sorted set `alsoFrom`, atomically. Returns them, lowest score first.
  async sortedSetTakeBelow(key: string, alsoFrom: string, below: number, limit: number): Promise<string[]> {
    const taken = await this.pool
      .eval(TAKE_BELOW, 2, this.addPrefix(key), this.addPrefix(alsoFrom), below, limit)
      .catch(failAs('SortedSetTakeFailed'));
    return taken as string[];
  }

  pipeline(): RedisPipeline {
    return new RedisPipeline(this.pool.pipeline(), (key) => this.addPrefix(key));
  }

  async serializeAndPublish(channel: string, value: unknown): Promise<void> {
    await this.pool.publish(channel, serialize(value)).catch(failAs('PublishError'));
  }
}
