import { Type, type Static } from 'typebox';
import { literalUnion, ROLES } from '../../shared/enums.js';
import { Nullable, Uuid } from '../../shared/http.js';

const Account = {
  name: Type.String({ minLength: 1, maxLength: 80 }),
  email: Type.String({ minLength: 3, maxLength: 254, pattern: '^[^@\\s]+@[^@\\s]+$' }),
  password: Type.String({ minLength: 10, maxLength: 128 }),
};
const Lat = Type.Number({ minimum: -90, maximum: 90 });
const Lng = Type.Number({ minimum: -180, maximum: 180 });

// One schema per role: what a role must supply is a type, not a handler check. `admin` has no variant, so it cannot self-register.
export const RegisterBody = Type.Union([
  Type.Object({ role: Type.Literal('customer'), ...Account, lat: Type.Optional(Lat), lng: Type.Optional(Lng) }),
  Type.Object({ role: Type.Literal('restaurant'), ...Account, lat: Lat, lng: Lng }),
  Type.Object({
    role: Type.Literal('rider'),
    ...Account,
    capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  }),
]);
export type RegisterBody = Static<typeof RegisterBody>;

export const LoginBody = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  password: Type.String({ minLength: 1, maxLength: 128 }),
});

export const PublicUser = Type.Object({
  id: Uuid,
  role: literalUnion(ROLES),
  name: Type.String(),
  email: Nullable(Type.String()),
});
export type PublicUser = Static<typeof PublicUser>;

export const Session = Type.Object({ token: Type.String(), user: PublicUser });
