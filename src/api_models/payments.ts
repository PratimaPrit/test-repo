import { Type, type Static } from 'typebox';
import { Uuid } from './common.js';

export const IncomingWebhookEvent = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 255 }),
  type: Type.String({ minLength: 1, maxLength: 100 }),
  data: Type.Object({
    order_id: Uuid,
    amount: Type.Number({ minimum: 0, maximum: 1_000_000_000 }),
  }),
});
export type IncomingWebhookEvent = Static<typeof IncomingWebhookEvent>;

// duplicate: this event id was already processed. underpaid: the amount is below the order total, so the order was not accepted.
export const WebhookResponse = Type.Object({
  received: Type.Literal(true),
  duplicate: Type.Optional(Type.Literal(true)),
  underpaid: Type.Optional(Type.Literal(true)),
});

// Required. A missing or malformed value is answered 401 by the signature check, which runs before this schema.
export const SignatureHeaders = Type.Object({
  'x-signature': Type.String({ description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + raw body)>' }),
});

export const MockPayParams = Type.Object({ orderId: Uuid });
export const MockPayResponse = Type.Object({ event_id: Type.String() });
