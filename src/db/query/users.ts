import { eq } from 'drizzle-orm';
import { now, type Executor } from '../client.js';
import { users, type NewUser, type UserRow } from '../schema/index.js';

// 9 bound parameters per row; stays far below the 65535-parameter protocol limit
const INSERT_CHUNK = 1000;

export async function insertUser(ex: Executor, user: NewUser): Promise<UserRow | undefined> {
  const [row] = await ex
    .insert(users)
    .values({ ...user, createdAt: now })
    .onConflictDoNothing({ target: users.email })
    .returning();
  return row;
}

export async function insertUsers(ex: Executor, rows: readonly NewUser[]): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await ex.insert(users).values(rows.slice(i, i + INSERT_CHUNK).map((user) => ({ ...user, createdAt: now })));
  }
}

export async function upsertAdmin(ex: Executor, admin: NewUser & { role: 'admin' }): Promise<void> {
  await ex
    .insert(users)
    .values({ ...admin, createdAt: now })
    .onConflictDoUpdate({ target: users.email, set: { passwordHash: admin.passwordHash, role: admin.role } });
}

export async function findUser(ex: Executor, id: string): Promise<UserRow | undefined> {
  const [row] = await ex.select().from(users).where(eq(users.id, id));
  return row;
}

export async function findUserByEmail(ex: Executor, email: string): Promise<UserRow | undefined> {
  const [row] = await ex.select().from(users).where(eq(users.email, email));
  return row;
}
