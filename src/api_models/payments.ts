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

export const WebhookResponse = Type.Object({ received: Type.Literal(true), duplicate: Type.Optional(Type.Literal(true)) });

export const SignatureHeaders = Type.Object({ 'x-signature': Type.Optional(Type.String({ maxLength: 200 })) });

export const MockPayParams = Type.Object({ orderId: Uuid });
export const MockPayResponse = Type.Object({ event_id: Type.String() });
