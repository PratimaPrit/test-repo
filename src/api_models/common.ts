import { Type, type TSchema, type TSchemaOptions } from 'typebox';
import type { Role } from '../common_enums/enums.js';
import { MAX_LATITUDE } from '../common_utils/geo.js';
import { ID_PATTERN, type Id, type IdKind } from '../common_utils/id_type.js';
import { ERROR_STATUS, ErrorResponse, type ErrorCode } from './errors.js';

// An id at the HTTP boundary. Validation is the character set and length only, so any well-formed id reaches
// the lookup and an unknown one is a 404, not a 400. Passing validation is what makes the string an Id<K>.
const idSchema = <K extends IdKind>(example: `${K}_${string}`) =>
  Type.Unsafe<Id<K>>(Type.String({ pattern: ID_PATTERN, examples: [example] }));

export const UserIdSchema = idSchema<Role>('customer_Xk2pQ9vLmN4rT7wZ1aBc');
export const CustomerIdSchema = idSchema<'customer'>('customer_Xk2pQ9vLmN4rT7wZ1aBc');
export const RestaurantIdSchema = idSchema<'restaurant'>('restaurant_b7Yd0HsE3uJf6KqM9nPa');
export const RiderIdSchema = idSchema<'rider'>('rider_Q4mZ8xVt2LcR5gWn1SyD');
export const OrderIdSchema = idSchema<'order'>('order_p3Ke9TaX6vNw0JrB5hUo');
export const OfferIdSchema = idSchema<'offer'>('offer_G1sF7dMy4QzC8kLe2RtV');
export const BatchIdSchema = idSchema<'batch'>('batch_n6WqA0jHx3PbY9uTc5Ei');
// Every coordinate enters through these two, so a position the location index cannot store is a 400 at the boundary.
export const Latitude = Type.Number({ minimum: -MAX_LATITUDE, maximum: MAX_LATITUDE });
export const Longitude = Type.Number({ minimum: -180, maximum: 180 });
export const PointSchema = Type.Object({ lat: Latitude, lng: Longitude });
export const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
export const IsoTime = Type.String({ description: 'ISO 8601 timestamp' });

export const OrderIdParams = Type.Object({ id: OrderIdSchema });
export const RiderIdParams = Type.Object({ id: RiderIdSchema });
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
