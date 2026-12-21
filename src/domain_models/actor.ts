import type { Role } from '../common_enums/enums.js';

export interface UserActor<R extends Role = Role> {
  readonly id: string;
  readonly role: R;
}

export interface SystemActor {
  readonly id: null;
  readonly role: 'system';
}

export type Actor = UserActor | SystemActor;

export const SYSTEM: SystemActor = { id: null, role: 'system' };
