import { Type, type TSchemaOptions } from 'typebox';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export const PAYMENT_STATUSES = ['pending', 'paid', 'failed'] as const;
export const OFFER_STATUSES = ['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED'] as const;
export const ORDER_EVENT_TYPES = ['status', 'assignment', 'payment', 'offer'] as const;
export const ACTOR_ROLES = [...ROLES, 'system'] as const;
export const OUTBOX_TOPICS = ['dispatch.requested', 'offer.expire', 'order.event'] as const;
export const TRACK_SIGNALS = ['status', 'assignment', 'route'] as const;
export const TRACK_EVENT_TYPES = ['snapshot', ...TRACK_SIGNALS, 'location'] as const;
export const SURGE_LEVELS = ['normal', 'busy', 'surge'] as const;
export const SUPPORT_INTENTS = ['where_is_my_order', 'why_late'] as const;
export const ANSWER_SOURCES = ['llm', 'rules'] as const;
export const DELAY_REASONS = [
  'ON_TIME',
  'PAYMENT_PENDING',
  'RESTAURANT_PREP_SLOW',
  'HIGH_DEMAND',
  'RIDER_UNRESPONSIVE',
  'NO_RIDER_AVAILABLE',
  'RIDER_PICKUP_DELAY',
  'BATCHED_ROUTE',
  'IN_TRANSIT_DELAY',
  'CANCELLED',
  'UNKNOWN',
] as const;

export type Role = (typeof ROLES)[number];
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export type OfferStatus = (typeof OFFER_STATUSES)[number];
export type OrderEventType = (typeof ORDER_EVENT_TYPES)[number];
export type ActorRole = (typeof ACTOR_ROLES)[number];
export type OutboxTopic = (typeof OUTBOX_TOPICS)[number];
export type TrackSignal = (typeof TRACK_SIGNALS)[number];
export type TrackEventType = (typeof TRACK_EVENT_TYPES)[number];
export type SurgeLevel = (typeof SURGE_LEVELS)[number];
export type SupportIntent = (typeof SUPPORT_INTENTS)[number];
export type AnswerSource = (typeof ANSWER_SOURCES)[number];
export type DelayReason = (typeof DELAY_REASONS)[number];

export function literalUnion<V extends string[]>(values: readonly [...V], options?: TSchemaOptions) {
  return Type.Enum(values, options);
}

export const TERMINAL_STATUSES: readonly OrderStatus[] = ['DELIVERED', 'CANCELLED'];
