import { Type, type Static } from 'typebox';
import { literalUnion, SURGE_LEVELS } from '../../shared/enums.js';

export const SurgeQuery = Type.Object({
  lat: Type.Number({ minimum: -90, maximum: 90 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
});

export const SurgeReading = Type.Object({
  waiting_orders: Type.Integer(),
  free_riders: Type.Integer(),
  ratio: Type.Number(),
  level: literalUnion(SURGE_LEVELS),
});
export type SurgeReading = Static<typeof SurgeReading>;
