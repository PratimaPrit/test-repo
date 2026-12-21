import { Type } from 'typebox';
import { CustomerIdSchema, Longitude, RestaurantIdSchema, RiderIdSchema } from './common.js';

const Count = Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 }));
// Actors are placed up to 3 km from `near`, so it stays far enough inside the latitude limit for every one of them to be storable.
const Near = Type.Object({ lat: Type.Number({ minimum: -85, maximum: 85 }), lng: Longitude });

export const EvalActorsRequest = Type.Object({
  riders: Count,
  restaurants: Count,
  customers: Count,
  near: Type.Optional(Near),
  rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
});

export const EvalActorsResponse = Type.Object({
  riders: Type.Array(Type.Object({ id: RiderIdSchema, token: Type.String(), capacity: Type.Integer() })),
  restaurants: Type.Array(Type.Object({ id: RestaurantIdSchema, token: Type.String() })),
  customers: Type.Array(Type.Object({ id: CustomerIdSchema, token: Type.String() })),
});
