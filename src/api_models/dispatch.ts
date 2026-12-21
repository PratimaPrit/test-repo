import { Type, type Static } from 'typebox';
import { SURGE_LEVELS } from '../common_enums/enums.js';
import { Latitude, literalUnion, Longitude } from './common.js';

export const SurgeRequest = Type.Object({ lat: Latitude, lng: Longitude });

export const SurgeResponse = Type.Object({
  waiting_orders: Type.Integer(),
  free_riders: Type.Integer(),
  ratio: Type.Number(),
  level: literalUnion(SURGE_LEVELS),
});
export type SurgeResponse = Static<typeof SurgeResponse>;
