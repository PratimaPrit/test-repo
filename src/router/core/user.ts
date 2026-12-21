import type { SignUpRequest } from '../../api_models/user.js';
import { generateId, type UserId } from '../../common_utils/id_type.js';
import type { Secret } from '../../masking/secret.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import type { User } from '../../domain_models/user.js';
import { insertRiders } from '../../storage_impl/riders.js';
import { findUser, findUserByEmail, insertUser, upsertAdmin } from '../../storage_impl/users.js';
import type { AppState } from '../routes/app.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from '../utils/password.js';

const DEFAULT_RIDER_CAPACITY = 2;

type UserState = Pick<AppState, 'store'>;

export async function signUp(state: UserState, request: SignUpRequest): Promise<User> {
  const passwordHash = await hashPassword(request.password);
  const { lat, lng } = request.role === 'rider' ? { lat: undefined, lng: undefined } : request;
  const rider =
    request.role === 'rider' ? { id: generateId('rider'), capacity: request.capacity ?? DEFAULT_RIDER_CAPACITY } : undefined;
  return state.store.transaction(async (tx) => {
    const user = await insertUser(tx, {
      id: rider?.id ?? generateId(request.role),
      role: request.role,
      name: request.name,
      email: request.email.toLowerCase(),
      passwordHash,
      location: lat === undefined || lng === undefined ? null : { lat, lng },
      isEval: false,
    });
    if (!user) throw new ApiErrorResponse('EMAIL_TAKEN', 'An account with this email already exists');
    if (rider) await insertRiders(tx, [rider]);
    return user;
  });
}

export async function signIn(state: UserState, email: string, password: string): Promise<User> {
  const user = await findUserByEmail(state.store.conn, email.toLowerCase());
  // an unknown email still costs one scrypt, so response time does not reveal which emails exist
  const matches = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !matches) throw new ApiErrorResponse('INVALID_CREDENTIALS', 'Email or password is incorrect');
  return user;
}

export async function getUser(state: UserState, id: UserId): Promise<User> {
  const user = await findUser(state.store.conn, id);
  if (!user) throw new ApiErrorResponse('UNAUTHENTICATED', 'This account no longer exists');
  return user;
}

export async function ensureAdmin(state: UserState, email: string, password: Secret): Promise<void> {
  await upsertAdmin(state.store.conn, {
    id: generateId('admin'),
    role: 'admin',
    name: 'Admin',
    email: email.toLowerCase(),
    passwordHash: await hashPassword(password.expose()),
    location: null,
    isEval: false,
  });
}
