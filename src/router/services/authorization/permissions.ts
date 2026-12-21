// Resource + scope, the unit a route asks for. Roles are granted permissions in roles.ts.
export const PERMISSIONS = [
  'AccountRead',
  'OrderRead',
  'OrderWrite',
  'OrderStatusWrite',
  'PaymentWrite',
  'RiderRead',
  'RiderWrite',
  'DispatchRead',
  'SupportWrite',
  'OperationsRead',
] as const;

export type Permission = (typeof PERMISSIONS)[number];
