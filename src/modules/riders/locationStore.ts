import { riderChannel, type RiderLocationMessage } from '../../redis/channels.js';
import type { Config } from '../../config.js';
import type { Point } from '../../shared/geo.js';
import type { Redis } from '../../redis/client.js';

const GEO_KEY = 'tomato:riders:geo';
const SEEN_KEY = 'tomato:riders:seen';
const SWEEP_BATCH = 500;

export interface RiderPosition extends Point {
  ts: number;
}

export interface NearbyRider extends Point {
  id: string;
  distM: number;
}

type GeoSearchReply = [member: string, dist: string, coords: [lng: string, lat: string]][];

export interface LocationStore {
  ping(riderId: string, point: Point): Promise<number>;
  pingMany(entries: readonly { id: string; point: Point }[]): Promise<void>;
  nearby(center: Point, radiusM: number, count: number): Promise<NearbyRider[]>;
  position(riderId: string): Promise<RiderPosition | null>;
  onlineCount(): Promise<number>;
  sweepOffline(): Promise<string[]>;
}

export function makeLocationStore(redis: Redis, config: Pick<Config, 'RIDER_OFFLINE_AFTER_MS'>): LocationStore {
  const staleBefore = () => Date.now() - config.RIDER_OFFLINE_AFTER_MS;

  return {
    async ping(riderId, point) {
      const ts = Date.now();
      const message: RiderLocationMessage = { lat: point.lat, lng: point.lng, ts };
      await redis
        .pipeline()
        .geoadd(GEO_KEY, point.lng, point.lat, riderId)
        .zadd(SEEN_KEY, ts, riderId)
        .publish(riderChannel(riderId), JSON.stringify(message))
        .exec();
      return ts;
    },

    async pingMany(entries) {
      if (entries.length === 0) return;
      const ts = Date.now();
      const pipeline = redis.pipeline();
      for (const { id, point } of entries) {
        pipeline.geoadd(GEO_KEY, point.lng, point.lat, id).zadd(SEEN_KEY, ts, id);
      }
      await pipeline.exec();
    },

    // Freshness is decided here, at read time, so correctness never depends on the offline sweeper having run.
    async nearby(center, radiusM, count) {
      const found = (await redis.call(
        'GEOSEARCH', GEO_KEY, 'FROMLONLAT', center.lng, center.lat,
        'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHDIST', 'WITHCOORD',
      )) as GeoSearchReply;
      if (found.length === 0) return [];
      const seen = await redis.zmscore(SEEN_KEY, ...found.map(([id]) => id));
      const cutoff = staleBefore();
      return found
        .filter((_, i) => Number(seen[i] ?? 0) >= cutoff)
        .map(([id, dist, [lng, lat]]) => ({ id, distM: Number(dist), lat: Number(lat), lng: Number(lng) }));
    },

    async position(riderId) {
      const [coords, seen] = await Promise.all([redis.geopos(GEO_KEY, riderId), redis.zscore(SEEN_KEY, riderId)]);
      const at = coords[0];
      const ts = Number(seen ?? 0);
      if (!at || ts < staleBefore()) return null;
      return { lat: Number(at[1]), lng: Number(at[0]), ts };
    },

    onlineCount: () => redis.zcount(SEEN_KEY, staleBefore(), '+inf'),

    async sweepOffline() {
      const stale = await redis.zrangebyscore(SEEN_KEY, '-inf', `(${staleBefore()}`, 'LIMIT', 0, SWEEP_BATCH);
      if (stale.length > 0) await redis.pipeline().zrem(SEEN_KEY, ...stale).zrem(GEO_KEY, ...stale).exec();
      return stale;
    },
  };
}
