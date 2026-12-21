import { randomUUID } from 'node:crypto';
import type { Deps } from '../../container.js';
import { insertRiders } from '../../db/query/riders.js';
import { findUser, findUserByEmail, insertUser, upsertAdmin } from '../../db/query/users.js';
import type { UserRow } from '../../db/schema/index.js';
import { AppError } from '../../shared/errors.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from './password.js';
import type { PublicUser, RegisterBody } from './schemas.js';

export const DEFAULT_RIDER_CAPACITY = 2;

export const toPublicUser = (user: UserRow): PublicUser => ({
  id: user.id,
  role: user.role,
  name: user.name,
  email: user.email,
});

export async function register(deps: Pick<Deps, 'db'>, input: RegisterBody): Promise<UserRow> {
  const passwordHash = await hashPassword(input.password);
  const location = input.role === 'rider' ? {} : { lat: input.lat, lng: input.lng };
  return deps.db.tx(async (tx) => {
    const user = await insertUser(tx, {
      id: randomUUID(),
      role: input.role,
      name: input.name,
      email: input.email.toLowerCase(),
      passwordHash,
      isEval: false,
      ...location,
    });
    if (!user) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists');
    if (input.role === 'rider') {
      await insertRiders(tx, [
        { userId: user.id, capacity: input.capacity ?? DEFAULT_RIDER_CAPACITY, activeCount: 0, reservedCount: 0 },
      ]);
    }
    return user;
  });
}

export async function login(deps: Pick<Deps, 'db'>, email: string, password: string): Promise<UserRow> {
  const user = await findUserByEmail(deps.db.orm, email.toLowerCase());
  const matches = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !matches) throw new AppError('INVALID_CREDENTIALS', 'Email or password is incorrect');
  return user;
}

export async function getUser(deps: Pick<Deps, 'db'>, id: string): Promise<UserRow> {
  const user = await findUser(deps.db.orm, id);
  if (!user) throw new AppError('UNAUTHENTICATED', 'This account no longer exists');
  return user;
}

export async function ensureAdmin(deps: Pick<Deps, 'db'>, email: string, password: string): Promise<void> {
  await upsertAdmin(deps.db.orm, {
    id: randomUUID(),
    role: 'admin',
    name: 'Admin',
    email: email.toLowerCase(),
    passwordHash: await hashPassword(password),
    isEval: false,
  });
}
