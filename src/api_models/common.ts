import { Type, type TSchema, type TSchemaOptions } from 'typebox';
import { ErrorResponse } from './errors.js';

const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$';

export const Uuid = Type.String({ pattern: UUID_PATTERN });
export const PointSchema = Type.Object({
  lat: Type.Number({ minimum: -90, maximum: 90 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
});
export const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
export const IsoTime = Type.String({ description: 'ISO 8601 timestamp' });

export const IdParams = Type.Object({ id: Uuid });
export const BEARER = [{ bearerAuth: [] }];

// A closed value set from common_enums as a schema: the HTTP boundary is where enum membership is checked.
export function literalUnion<V extends string[]>(values: readonly [...V], options?: TSchemaOptions) {
  return Type.Enum(values, options);
}

export const withErrors = <R extends Record<number, TSchema>>(success: R) => ({ ...success, default: ErrorResponse });
