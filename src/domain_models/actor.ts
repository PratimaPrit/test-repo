import type { Role } from '../common_enums/enums.js';
import type { UserId } from '../common_utils/id_type.js';

// One shape per role, so checking `actor.role` also narrows `actor.id` to that role's kind of id.
export type UserActor<R extends Role = Role> = { [K in R]: { readonly id: UserId<K>; readonly role: K } }[R];

export interface SystemActor {
  readonly id: null;
  readonly role: 'system';
}

export type Actor = UserActor | SystemActor;

export const SYSTEM: SystemActor = { id: null, role: 'system' };
