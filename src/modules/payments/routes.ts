import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { Deps } from '../../container.js';
import { AppError } from '../../shared/errors.js';
import { BEARER, withErrors } from '../../shared/http.js';
import { MockPayParams, MockPayResponse, SignatureHeaders, WebhookAck, WebhookEvent } from './schemas.js';
import { handleEvent, mockSuccessEvent } from './service.js';
import { sign, verify } from './signature.js';

const WEBHOOK_PATH = '/api/payments/webhook';
const nowSeconds = () => Math.floor(Date.now() / 1000);

export const webhookRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    const { WEBHOOK_SECRET, WEBHOOK_TOLERANCE_S, WEBHOOK_DUPLICATE_STATUS } = deps.config;

    // In this scope the body stays an unparsed Buffer until its signature has been verified.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

    app.post(
      WEBHOOK_PATH,
      {
        bodyLimit: 65536,
        config: { rateLimit: false },
        preValidation: async (request) => {
          const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
          verify(raw, request.headers['x-signature'], WEBHOOK_SECRET, WEBHOOK_TOLERANCE_S, nowSeconds());
          try {
            request.body = JSON.parse(raw.toString('utf8'));
          } catch {
            throw new AppError('VALIDATION_ERROR', 'Body is not valid JSON');
          }
        },
        schema: {
          tags: ['payments'],
          summary: 'Signed payment provider webhook',
          description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + raw body)>`.',
          headers: SignatureHeaders,
          body: WebhookEvent,
          response: withErrors({ 200: WebhookAck }),
        },
      },
      async (request, reply) => {
        const outcome = await handleEvent(deps, request.body);
        if (outcome === 'duplicate') {
          return reply.code(WEBHOOK_DUPLICATE_STATUS).send({ received: true, duplicate: true });
        }
        return { received: true as const };
      },
    );
  };

export const mockPaymentRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    app.post(
      '/api/payments/mock/:orderId/pay',
      {
        onRequest: [app.authenticate, app.requireRole('customer', 'admin')],
        schema: {
          tags: ['payments'],
          summary: 'Test hook: deliver a signed payment.succeeded webhook for an order',
          security: BEARER,
          params: MockPayParams,
          response: withErrors({ 202: MockPayResponse }),
        },
      },
      async (request, reply) => {
        const event = await mockSuccessEvent(deps, request.params.orderId, request.actor);
        const payload = JSON.stringify(event);
        const delivery = await app.inject({
          method: 'POST',
          url: WEBHOOK_PATH,
          headers: { 'content-type': 'application/json', 'x-signature': sign(payload, deps.config.WEBHOOK_SECRET, nowSeconds()) },
          payload,
        });
        if (delivery.statusCode >= 300) throw new AppError('INTERNAL_ERROR', 'Mock payment delivery failed');
        return reply.code(202).send({ event_id: event.id });
      },
    );
  };
