import { Type, type TSchema, type TSchemaOptions } from 'typebox';
import { ERROR_STATUS, ErrorResponse, type ErrorCode } from './errors.js';

// Any 8-4-4-4-12 hex id: the version nibble is not checked, so v7 and nil UUIDs reach the lookup and get a 404.
const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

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

// What every bearer-authenticated route can answer besides its own errors.
export const AUTH_ERRORS = ['UNAUTHENTICATED', 'FORBIDDEN', 'RATE_LIMITED'] as const satisfies readonly ErrorCode[];

// Response map for a route: its success bodies plus one documented response per status its error codes map to.
export function withErrors<R extends Record<number, TSchema>>(success: R, codes: readonly ErrorCode[] = []) {
  const documented: Record<number, TSchema> = {};
  for (const [status, group] of Map.groupBy(codes, (code) => ERROR_STATUS[code])) {
    documented[status] = { ...ErrorResponse, description: `Error envelope with code ${group.join(' or ')}` };
  }
  const fallback = { ...ErrorResponse, description: 'Any other failure, in the same error envelope' };
  // typed as the success map only: handlers return success bodies, errors are thrown and shaped by the error handler
  return { ...success, ...documented, default: fallback } as R & { default: typeof ErrorResponse };
}
