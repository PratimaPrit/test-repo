export interface PaymentEventNew {
  id: string;
  type: string;
  orderId: string;
  amount: number;
  // the event exactly as the provider sent it, kept for audit
  payload: unknown;
}
