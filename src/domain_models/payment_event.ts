import type { OrderId } from '../common_utils/id_type.js';

export interface PaymentEventNew {
  // chosen by the payment provider, so it is not one of our id kinds
  id: string;
  type: string;
  orderId: OrderId;
  amount: number;
  // the event exactly as the provider sent it, kept for audit
  payload: unknown;
}
