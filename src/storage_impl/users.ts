import type { Connection } from '../drizzle_models/lib.js';
import * as query from '../drizzle_models/query/users.js';
import { userFromStorage, userToStorageNew, type User, type UserNew } from '../domain_models/user.js';
import { optional } from './utils.js';

export const findUser = optional(query.findUser, userFromStorage);
export const findUserByEmail = optional(query.findUserByEmail, userFromStorage);

// undefined when the email is already registered
export async function insertUser(conn: Connection, user: UserNew): Promise<User | undefined> {
  const row = await query.insertUser(conn, userToStorageNew(user));
  return row && userFromStorage(row);
}

export function insertUsers(conn: Connection, users: readonly UserNew[]): Promise<void> {
  return query.insertUsers(conn, users.map(userToStorageNew));
}

export function upsertAdmin(conn: Connection, admin: UserNew<'admin'>): Promise<void> {
  return query.upsertAdmin(conn, { ...userToStorageNew(admin), role: admin.role });
}
