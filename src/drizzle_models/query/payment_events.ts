import { now, type Transaction } from '../lib.js';
import { paymentEvents, type PaymentEventNew } from '../schema/index.js';

// Returns false when this event id was already recorded: the primary key is the dedupe.
export async function recordPaymentEvent(tx: Transaction, event: PaymentEventNew): Promise<boolean> {
  const inserted = await tx
    .insert(paymentEvents)
    .values({ ...event, receivedAt: now })
    .onConflictDoNothing({ target: paymentEvents.id })
    .returning({ id: paymentEvents.id });
  return inserted.length === 1;
}
