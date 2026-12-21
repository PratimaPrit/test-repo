import { eq } from 'drizzle-orm';
import { now, type Connection } from '../lib.js';
import { users, type UserNew, type User } from '../schema/index.js';
import type { UserId } from '../../common_utils/id_type.js';

// 9 bound parameters per row; stays far below the 65535-parameter protocol limit
const INSERT_CHUNK = 1000;

export async function insertUser(conn: Connection, user: UserNew): Promise<User | undefined> {
  const [row] = await conn
    .insert(users)
    .values({ ...user, createdAt: now })
    .onConflictDoNothing({ target: users.email })
    .returning();
  return row;
}

export async function insertUsers(conn: Connection, rows: readonly UserNew[]): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await conn.insert(users).values(rows.slice(i, i + INSERT_CHUNK).map((user) => ({ ...user, createdAt: now })));
  }
}

export async function upsertAdmin(conn: Connection, admin: UserNew & { role: 'admin' }): Promise<void> {
  await conn
    .insert(users)
    .values({ ...admin, createdAt: now })
    .onConflictDoUpdate({ target: users.email, set: { passwordHash: admin.passwordHash, role: admin.role } });
}

export async function findUser(conn: Connection, id: UserId): Promise<User | undefined> {
  const [row] = await conn.select().from(users).where(eq(users.id, id));
  return row;
}

export async function findUserByEmail(conn: Connection, email: string): Promise<User | undefined> {
  const [row] = await conn.select().from(users).where(eq(users.email, email));
  return row;
}
