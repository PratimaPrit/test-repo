import type { Role } from '../../common_enums/enums.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import type { Permission } from './authorization/permissions.js';
import { ROLE_PERMISSIONS, type RolesWith } from './authorization/roles.js';

export function checkPermission<P extends Permission>(required: P, role: Role): asserts role is RolesWith<P> {
  const granted: readonly Permission[] = ROLE_PERMISSIONS[role];
  if (!granted.includes(required)) throw new ApiErrorResponse('FORBIDDEN', 'Your role may not call this endpoint', []);
}
