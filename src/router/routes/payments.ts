import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { AUTH_ERRORS, BEARER, withErrors } from '../../api_models/common.js';
import { IncomingWebhookEvent, MockPayParams, MockPayResponse, SignatureHeaders, WebhookResponse } from '../../api_models/payments.js';
import type { Flow } from '../../common_enums/flow.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import { handleEvent, mockSuccessEvent } from '../core/payments.js';
import { serverWrap } from '../services/api.js';
import { JWTAuth, NoAuth } from '../services/authentication.js';
import { sign, WebhookSignatureAuth } from '../services/authentication/webhook.js';
import type { AppState } from './app.js';

const WEBHOOK_PATH = '/api/payments/webhook';

export const webhookServer =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const signatureAuth = new WebhookSignatureAuth();
    // the signature check in preValidation is this route's authentication; nothing further to prove in the handler
    const noAuth = new NoAuth();

    // In this scope the body stays an unparsed Buffer until its signature has been verified.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

    app.post(
      WEBHOOK_PATH,
      {
        bodyLimit: 65536,
        config: { rateLimit: false },
        preValidation: async (request) => {
          const verified = await signatureAuth.authenticateAndFetch(request, state);
          try {
            request.body = JSON.parse(verified.toString('utf8'));
          } catch {
            throw new ApiErrorResponse('VALIDATION_ERROR', 'Body is not valid JSON');
          }
        },
        schema: {
          tags: ['payments'],
          operationId: 'IncomingWebhookReceive' satisfies Flow, security: [], summary: 'Signed payment provider webhook',
          description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + raw body)>`.',
          headers: SignatureHeaders,
          body: IncomingWebhookEvent,
          response: withErrors({ 200: WebhookResponse }, [
            'INVALID_SIGNATURE',
            'SIGNATURE_EXPIRED',
            'VALIDATION_ERROR',
            'ORDER_NOT_FOUND',
            'PAYLOAD_TOO_LARGE',
          ]),
        },
      },
      async (request, reply) => {
        const outcome = await serverWrap('IncomingWebhookReceive', state, request, (state) => handleEvent(state, request.body), noAuth);
        switch (outcome) {
          case 'duplicate':
            return reply.code(state.conf.WEBHOOK_DUPLICATE_STATUS).send({ received: true, duplicate: true });
          case 'underpaid':
            return { received: true as const, underpaid: true as const };
          case 'processed':
            return { received: true as const };
        }
      },
    );
  };

export const mockServer =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const paymentWrite = new JWTAuth('PaymentWrite');

    app.post(
      '/api/payments/mock/:orderId/pay',
      {
        preParsing: paymentWrite.guard(state),
        schema: {
          tags: ['payments'],
          operationId: 'PaymentsMockPay' satisfies Flow, summary: 'Test hook: deliver a signed payment.succeeded webhook for an order',
          security: BEARER,
          params: MockPayParams,
          response: withErrors({ 202: MockPayResponse }, [...AUTH_ERRORS, 'VALIDATION_ERROR', 'ORDER_NOT_FOUND']),
        },
      },
      async (request, reply) => {
        const event = await serverWrap(
          'PaymentsMockPay',
          state,
          request,
          (state, actor) => mockSuccessEvent(state, request.params.orderId, actor),
          paymentWrite,
        );
        const payload = JSON.stringify(event);
        const signature = sign(payload, state.conf.WEBHOOK_SECRET, Math.floor(Date.now() / 1000));
        const delivery = await app.inject({
          method: 'POST',
          url: WEBHOOK_PATH,
          headers: { 'content-type': 'application/json', 'x-signature': signature },
          payload,
        });
        if (delivery.statusCode >= 300) throw new ApiErrorResponse('INTERNAL_ERROR', 'Mock payment delivery failed');
        return reply.code(202).send({ event_id: event.id });
      },
    );
  };
