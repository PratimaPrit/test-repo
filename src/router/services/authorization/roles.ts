import type { Role } from '../../../common_enums/enums.js';
import type { Permission } from './permissions.js';

// The whole access matrix. A permission here opens the route; which objects the caller may touch
// (their own order, their own rider record) is decided in core against the object itself.
export const ROLE_PERMISSIONS = {
  customer: [
    'AccountRead',
    'OrderRead',
    'OrderWrite',
    'OrderStatusWrite',
    'PaymentWrite',
    'DispatchRead',
    'SupportWrite',
  ],
  restaurant: ['AccountRead', 'OrderRead', 'OrderStatusWrite', 'DispatchRead'],
  rider: ['AccountRead', 'OrderRead', 'OrderStatusWrite', 'RiderRead', 'RiderWrite', 'DispatchRead'],
  admin: [
    'AccountRead',
    'OrderRead',
    'OrderStatusWrite',
    'PaymentWrite',
    'RiderRead',
    'RiderWrite',
    'DispatchRead',
    'SupportWrite',
    'OperationsRead',
  ],
} as const satisfies Record<Role, readonly Permission[]>;

// The roles that hold permission P, computed from the matrix: authenticating with P narrows the caller to these.
export type RolesWith<P extends Permission> = {
  [R in Role]: P extends (typeof ROLE_PERMISSIONS)[R][number] ? R : never;
}[Role];
