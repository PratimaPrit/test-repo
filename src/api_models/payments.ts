import { Type, type Static } from 'typebox';
import { OrderIdSchema } from './common.js';

export const IncomingWebhookEvent = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 255 }),
  type: Type.String({ minLength: 1, maxLength: 100 }),
  data: Type.Object({
    order_id: OrderIdSchema,
    amount: Type.Number({ minimum: 0, maximum: 1_000_000_000 }),
  }),
});
export type IncomingWebhookEvent = Static<typeof IncomingWebhookEvent>;

export const WebhookResponse = Type.Object({
  received: Type.Literal(true),
  duplicate: Type.Optional(Type.Literal(true)),
});

// Required. A missing or malformed value is answered 401 by the signature check, which runs before this schema.
export const SignatureHeaders = Type.Object({
  'x-signature': Type.String({ description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + raw body)>' }),
});

export const MockPayParams = Type.Object({ orderId: OrderIdSchema });
export const MockPayResponse = Type.Object({ event_id: Type.String() });
