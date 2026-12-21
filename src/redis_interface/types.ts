import type { Point } from '../common_utils/geo.js';

export interface RedisSettings {
  url: string;
  // prepended to every key by the pool, so callers never build a namespaced key by hand
  keyPrefix: string;
}

export interface GeoMember {
  member: string;
  point: Point;
}

export interface GeoSearchEntry extends GeoMember {
  distanceM: number;
}

export interface PubSubMessage {
  channel: string;
  value: string;
}

export type ScoreBound = number | '-inf' | '+inf';
