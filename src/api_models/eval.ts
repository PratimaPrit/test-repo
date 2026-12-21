import { Type } from 'typebox';
import { CustomerIdSchema, PointSchema, RestaurantIdSchema, RiderIdSchema } from './common.js';

const Count = Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 }));

export const EvalActorsRequest = Type.Object({
  riders: Count,
  restaurants: Count,
  customers: Count,
  near: Type.Optional(PointSchema),
  rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
});

export const EvalActorsResponse = Type.Object({
  riders: Type.Array(Type.Object({ id: RiderIdSchema, token: Type.String(), capacity: Type.Integer() })),
  restaurants: Type.Array(Type.Object({ id: RestaurantIdSchema, token: Type.String() })),
  customers: Type.Array(Type.Object({ id: CustomerIdSchema, token: Type.String() })),
});
