import type { Transaction } from '../drizzle_models/lib.js';
import * as query from '../drizzle_models/query/payment_events.js';
import type { PaymentEventNew } from '../domain_models/payment_event.js';

// false when this event id was already recorded
export const recordPaymentEvent: (tx: Transaction, event: PaymentEventNew) => Promise<boolean> =
  query.recordPaymentEvent;
