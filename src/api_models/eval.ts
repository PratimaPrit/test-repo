import { Type } from 'typebox';
import { PointSchema, Uuid } from './common.js';

const Count = Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 }));
const Credential = Type.Object({ id: Uuid, token: Type.String() });

export const EvalActorsRequest = Type.Object({
  riders: Count,
  restaurants: Count,
  customers: Count,
  near: Type.Optional(PointSchema),
  rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
});

export const EvalActorsResponse = Type.Object({
  riders: Type.Array(Type.Object({ id: Uuid, token: Type.String(), capacity: Type.Integer() })),
  restaurants: Type.Array(Credential),
  customers: Type.Array(Credential),
});
