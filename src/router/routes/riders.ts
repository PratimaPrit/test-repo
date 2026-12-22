import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { AUTH_ERRORS, BEARER, PointSchema, RiderIdParams, withErrors } from '../../api_models/common.js';
import {
  OfferAcceptResponse,
  OfferListResponse,
  OfferParams,
  RiderLocationResponse,
  RiderResponse,
  RiderRouteResponse,
} from '../../api_models/riders.js';
import type { Flow } from '../../common_enums/flow.js';
import { acceptPointAliases } from '../utils/aliases.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import { acceptOffer, listOpenOffers } from '../core/dispatch.js';
import { viewOf } from '../core/orders.js';
import { getRiderRoute, getRiderState } from '../core/riders.js';
import { serverWrap } from '../services/api.js';
import { JWTAuthRiderFromRoute } from '../services/authentication.js';
import { iso, offerResponse, orderResponse, riderResponse, riderRouteResponse } from '../types/transformers.js';
import type { AppState } from './app.js';

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const tags = ['riders'];
    const riderRead = new JWTAuthRiderFromRoute('RiderRead');
    const riderWrite = new JWTAuthRiderFromRoute('RiderWrite');
    const readErrors = [...AUTH_ERRORS, 'VALIDATION_ERROR'] as const;

    // Hot path: token check, rate-limit check and one Redis pipeline. No SQL.
    app.post(
      '/api/riders/:id/location',
      {
        preParsing: riderWrite.guard(state),
        preValidation: acceptPointAliases,
        schema: {
          tags,
          operationId: 'RiderLocationUpdate' satisfies Flow,
          summary: 'Report the rider position (also the liveness signal)',
          security: BEARER,
          params: RiderIdParams,
          body: PointSchema,
          response: withErrors({ 200: RiderLocationResponse }, [...readErrors, 'SERVICE_UNAVAILABLE']),
        },
      },
      (request) =>
        serverWrap(
          'RiderLocationUpdate',
          state,
          request,
          async (state) => {
            const ts = await state.locations.ping(request.params.id, request.body);
            return { ok: true as const, online: true as const, ts: iso(new Date(ts)) };
          },
          riderWrite,
        ),
    );

    app.get(
      '/api/riders/:id',
      {
        preParsing: riderRead.guard(state),
        schema: {
          tags,
          operationId: 'RiderRetrieve' satisfies Flow,
          summary: 'Rider capacity, load and presence',
          security: BEARER,
          params: RiderIdParams,
          response: withErrors({ 200: RiderResponse }, [...readErrors, 'NOT_FOUND']),
        },
      },
      (request) =>
        serverWrap(
          'RiderRetrieve',
          state,
          request,
          async (state) => riderResponse(await getRiderState(state, request.params.id)),
          riderRead,
        ),
    );

    app.get(
      '/api/riders/:id/route',
      {
        preParsing: riderRead.guard(state),
        schema: {
          tags,
          operationId: 'RiderRouteRetrieve' satisfies Flow,
          summary: 'Ordered stops for the rider’s active orders',
          security: BEARER,
          params: RiderIdParams,
          response: withErrors({ 200: RiderRouteResponse }, readErrors),
        },
      },
      (request) =>
        serverWrap(
          'RiderRouteRetrieve',
          state,
          request,
          async (state) => riderRouteResponse(await getRiderRoute(state, request.params.id)),
          riderRead,
        ),
    );

    app.get(
      '/api/riders/:id/offers',
      {
        preParsing: riderRead.guard(state),
        schema: {
          tags,
          operationId: 'RiderOffersList' satisfies Flow,
          summary: 'Offers currently awaiting this rider',
          security: BEARER,
          params: RiderIdParams,
          response: withErrors({ 200: OfferListResponse }, readErrors),
        },
      },
      (request) =>
        serverWrap(
          'RiderOffersList',
          state,
          request,
          async (state) => ({ offers: (await listOpenOffers(state, request.params.id)).map(offerResponse) }),
          riderRead,
        ),
    );

    app.post(
      '/api/riders/:id/offers/:offerId/accept',
      {
        preParsing: riderWrite.guard(state),
        schema: {
          tags,
          operationId: 'RiderOfferAccept' satisfies Flow,
          summary: 'Accept an offer (idempotent)',
          security: BEARER,
          params: OfferParams,
          response: withErrors({ 200: OfferAcceptResponse }, [...readErrors, 'OFFER_NOT_FOUND', 'OFFER_NOT_AVAILABLE']),
        },
      },
      (request) =>
        serverWrap(
          'RiderOfferAccept',
          state,
          request,
          async (state) => {
            // the offer is accepted for the rider in the path, which the auth type has tied to the caller
            const result = await acceptOffer(state, { id: request.params.id, role: 'rider' }, request.params.offerId);
            switch (result.outcome) {
              case 'not_found':
                throw new ApiErrorResponse('OFFER_NOT_FOUND', 'Offer not found', []);
              case 'unavailable':
                throw new ApiErrorResponse(
                  'OFFER_NOT_AVAILABLE',
                  'This offer has expired or the order was assigned elsewhere',
                  [],
                );
              case 'accepted':
                return {
                  offer_id: result.offer.id,
                  order_id: result.order.id,
                  status: 'ACCEPTED' as const,
                  order: orderResponse(await viewOf(state, result.order)),
                };
            }
          },
          riderWrite,
        ),
    );
  };
