import type { Point } from '../../common_utils/geo.js';
import type { RiderId } from '../../common_utils/id_type.js';
import type { RedisConnectionPool } from '../../redis_interface/index.js';
import type { Settings } from '../../router/configs/settings.js';
import { riderChannel, type RiderLocationMessage } from './pub_sub.js';

// The braces are a Redis Cluster hash tag: both keys land in one slot, which the sweep script and the ping pipeline need.
const GEO_KEY = '{riders}:geo';
const SEEN_KEY = '{riders}:seen';
const SWEEP_BATCH = 500;

export interface RiderPosition extends Point {
  ts: number;
}

export interface NearbyRider extends Point {
  id: RiderId;
  distM: number;
}

export interface NearbySearch {
  // online riders only, nearest first
  riders: NearbyRider[];
  // the index held at least `count` entries in the radius, so a larger count may find riders this search did not reach
  truncated: boolean;
}

// Rider positions live only in Redis: a ping is one pipeline and never a SQL write.
export interface RiderLocationStore {
  ping(riderId: RiderId, point: Point): Promise<number>;
  pingMany(entries: readonly { id: RiderId; point: Point }[]): Promise<void>;
  nearby(center: Point, radiusM: number, count: number): Promise<NearbySearch>;
  position(riderId: RiderId): Promise<RiderPosition | null>;
  onlineCount(): Promise<number>;
  sweepOffline(): Promise<RiderId[]>;
}

// Both keys are written only by `ping` and `pingMany`, which take rider ids, so a member read back is one.
const riderIdOf = (member: string) => member as RiderId;

export function makeRiderLocationStore(
  redis: RedisConnectionPool,
  conf: Pick<Settings, 'RIDER_OFFLINE_AFTER_MS'>,
): RiderLocationStore {
  const staleBefore = () => Date.now() - conf.RIDER_OFFLINE_AFTER_MS;

  return {
    async ping(riderId, point) {
      const ts = Date.now();
      const message: RiderLocationMessage = { lat: point.lat, lng: point.lng, ts };
      await redis
        .pipeline()
        .geoAdd(GEO_KEY, [{ member: riderId, point }])
        .sortedSetAdd(SEEN_KEY, ts, riderId)
        .serializeAndPublish(riderChannel(riderId), message)
        .exec();
      return ts;
    },

    async pingMany(entries) {
      if (entries.length > 0) {
        const ts = Date.now();
        const pipeline = redis.pipeline().geoAdd(
          GEO_KEY,
          entries.map(({ id, point }) => ({ member: id, point })),
        );
        for (const { id } of entries) pipeline.sortedSetAdd(SEEN_KEY, ts, id);
        await pipeline.exec();
      }
    },

    // Freshness is decided here, at read time, so correctness never depends on the offline sweeper having run.
    async nearby(center, radiusM, count) {
      const found = await redis.geoSearchByRadius(GEO_KEY, center, radiusM, count);
      const seen =
        found.length === 0
          ? []
          : await redis.sortedSetScores(
              SEEN_KEY,
              found.map((entry) => entry.member),
            );
      const cutoff = staleBefore();
      const riders = found
        .filter((_, index) => seen[index] !== undefined && seen[index] >= cutoff)
        .map(({ member, distanceM, point }) => ({ id: riderIdOf(member), distM: distanceM, ...point }));
      // judged on what the index returned, not on who is still online: stale entries must not hide riders behind them
      return { riders, truncated: found.length === count };
    },

    async position(riderId) {
      const [at, ts] = await Promise.all([
        redis.geoPosition(GEO_KEY, riderId),
        redis.sortedSetScore(SEEN_KEY, riderId),
      ]);
      return at === undefined || ts === undefined || ts < staleBefore() ? null : { ...at, ts };
    },

    onlineCount: () => redis.sortedSetCount(SEEN_KEY, staleBefore(), '+inf'),

    async sweepOffline() {
      // read and removal are one atomic step, so a rider who pings during the sweep is never removed while online
      const stale = await redis.sortedSetTakeBelow(SEEN_KEY, GEO_KEY, staleBefore(), SWEEP_BATCH);
      return stale.map(riderIdOf);
    },
  };
}
