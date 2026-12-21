import type { OutboxTopic } from '../common_enums/enums.js';
import type { OutboxPayloads } from '../common_types/outbox.js';

export type { OutboxPayloads };

// A claimed outbox row: the topic selects the payload type, so a relay can switch on it exhaustively.
export type OutboxMessage = {
  [T in OutboxTopic]: { id: number; topic: T; payload: OutboxPayloads[T]; delayMs: number };
}[OutboxTopic];
