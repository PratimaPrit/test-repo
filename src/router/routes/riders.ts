import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { BEARER, IdParams, PointSchema, withErrors } from '../../api_models/common.js';
import {
  OfferAcceptResponse,
  OfferListResponse,
  OfferParams,
  RiderLocationResponse,
  RiderResponse,
  RiderRouteResponse,
} from '../../api_models/riders.js';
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

    // Hot path: token check, rate-limit check and one Redis pipeline. No SQL.
    app.post(
      '/api/riders/:id/location',
      {
        schema: {
          tags,
          summary: 'Report the rider position (also the liveness signal)',
          security: BEARER,
          params: IdParams,
          body: PointSchema,
          response: withErrors({ 200: RiderLocationResponse }),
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
      { schema: { tags, summary: 'Rider capacity, load and presence', security: BEARER, params: IdParams, response: withErrors({ 200: RiderResponse }) } },
      (request) =>
        serverWrap('RiderRetrieve', state, request, async (state) => riderResponse(await getRiderState(state, request.params.id)), riderRead),
    );

    app.get(
      '/api/riders/:id/route',
      { schema: { tags, summary: 'Ordered stops for the rider’s active orders', security: BEARER, params: IdParams, response: withErrors({ 200: RiderRouteResponse }) } },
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
      { schema: { tags, summary: 'Offers currently awaiting this rider', security: BEARER, params: IdParams, response: withErrors({ 200: OfferListResponse }) } },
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
      { schema: { tags, summary: 'Accept an offer (idempotent)', security: BEARER, params: OfferParams, response: withErrors({ 200: OfferAcceptResponse }) } },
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
                throw new ApiErrorResponse('OFFER_NOT_FOUND', 'Offer not found');
              case 'unavailable':
                throw new ApiErrorResponse('OFFER_NOT_AVAILABLE', 'This offer has expired or the order was assigned elsewhere');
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
