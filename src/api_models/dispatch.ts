import { Type, type Static } from 'typebox';
import { SURGE_LEVELS } from '../common_enums/enums.js';
import { literalUnion } from './common.js';

export const SurgeRequest = Type.Object({
  lat: Type.Number({ minimum: -90, maximum: 90 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
});

export const SurgeResponse = Type.Object({
  waiting_orders: Type.Integer(),
  free_riders: Type.Integer(),
  ratio: Type.Number(),
  level: literalUnion(SURGE_LEVELS),
});
export type SurgeResponse = Static<typeof SurgeResponse>;
