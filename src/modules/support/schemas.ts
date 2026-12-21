import { Type, type Static } from 'typebox';
import { ANSWER_SOURCES, DELAY_REASONS, literalUnion, ORDER_STATUSES, SUPPORT_INTENTS } from '../../shared/enums.js';
import { Nullable, Uuid } from '../../shared/http.js';

export const AskBody = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 500 }),
  order_id: Type.Optional(Uuid),
});

const StageSeconds = Nullable(Type.Integer());

export const DelaySchema = Type.Object({
  is_late: Type.Boolean(),
  late_by_seconds: Type.Integer(),
  reason_code: literalUnion(DELAY_REASONS),
  reason_text: Type.String(),
  stages: Type.Object({
    payment_s: StageSeconds,
    prep_s: StageSeconds,
    assignment_s: StageSeconds,
    pickup_s: StageSeconds,
    transit_s: StageSeconds,
  }),
  expired_offers: Type.Integer(),
  surge_ratio: Nullable(Type.Number()),
});

export const AskResponse = Type.Object({
  answer: Type.String(),
  order_id: Nullable(Uuid),
  status: Nullable(literalUnion(ORDER_STATUSES)),
  eta_seconds: Nullable(Type.Integer()),
  intent: literalUnion(SUPPORT_INTENTS),
  delay: Nullable(DelaySchema),
  source: literalUnion(ANSWER_SOURCES),
  tool_calls: Type.Array(Type.Object({ name: Type.String(), input: Type.Unknown(), output: Type.Unknown() })),
});
export type AskResponse = Static<typeof AskResponse>;
