import type { Role } from '../common_enums/enums.js';
import type { Point } from '../common_utils/geo.js';
import type { UserId } from '../common_utils/id_type.js';
import type * as storage from '../drizzle_models/schema/users.js';

export interface User<R extends Role = Role> {
  id: UserId<R>;
  role: R;
  name: string;
  email: string | null;
  passwordHash: string | null;
  location: Point | null;
  isEval: boolean;
  createdAt: Date;
}

export type UserNew<R extends Role = Role> = Omit<User<R>, 'createdAt'>;

export function userFromStorage(row: storage.User): User {
  const { lat, lng, ...rest } = row;
  return { ...rest, location: lat === null || lng === null ? null : { lat, lng } };
}

export function userToStorageNew(user: UserNew): storage.UserNew {
  const { location, ...rest } = user;
  return { ...rest, lat: location?.lat ?? null, lng: location?.lng ?? null };
}
