import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { Deps } from '../../container.js';
import { AppError } from '../../shared/errors.js';
import { BEARER, IdParams, iso, PointSchema, withErrors } from '../../shared/http.js';
import { acceptOffer, listOpenOffers } from '../dispatch/service.js';
import { dropoffOf, pickupOf } from '../orders/points.js';
import { serializeOrder } from '../orders/serialize.js';
import { viewOf } from '../orders/service.js';
import { AcceptResponse, OfferParams, OffersResponse, PingResponse, RiderProfile, RouteResponse } from './schemas.js';
import { getRiderRoute, getRiderState } from './service.js';

export const riderRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    const tags = ['riders'];
    const self = { onRequest: [app.authenticate, app.requireSelfRider] };

    // Hot path: token check, rate-limit check and one Redis pipeline. No SQL.
    app.post(
      '/api/riders/:id/location',
      {
        ...self,
        schema: {
          tags,
          summary: 'Report the rider position (also the liveness signal)',
          security: BEARER,
          params: IdParams,
          body: PointSchema,
          response: withErrors({ 200: PingResponse }),
        },
      },
      async (request) => {
        const ts = await deps.locations.ping(request.params.id, request.body);
        return { ok: true as const, online: true as const, ts: iso(new Date(ts)) };
      },
    );

    app.get(
      '/api/riders/:id',
      { ...self, schema: { tags, summary: 'Rider capacity, load and presence', security: BEARER, params: IdParams, response: withErrors({ 200: RiderProfile }) } },
      async (request) => {
        const { rider, pendingOffers, position } = await getRiderState(deps, request.params.id);
        return {
          id: rider.userId,
          capacity: rider.capacity,
          active_orders: rider.activeCount,
          pending_offers: pendingOffers,
          online: position !== null,
          location: position && { lat: position.lat, lng: position.lng },
          last_seen_at: position && iso(new Date(position.ts)),
        };
      },
    );

    app.get(
      '/api/riders/:id/route',
      { ...self, schema: { tags, summary: 'Ordered stops for the rider’s active orders', security: BEARER, params: IdParams, response: withErrors({ 200: RouteResponse }) } },
      async (request) => {
        const { stops, timed } = await getRiderRoute(deps, request.params.id);
        return {
          stops: stops.map((stop) => ({
            type: stop.type,
            order_id: stop.orderId,
            lat: stop.lat,
            lng: stop.lng,
            eta_seconds: timed ? stop.etaSeconds : null,
          })),
        };
      },
    );

    app.get(
      '/api/riders/:id/offers',
      { ...self, schema: { tags, summary: 'Offers currently awaiting this rider', security: BEARER, params: IdParams, response: withErrors({ 200: OffersResponse }) } },
      async (request) => ({
        offers: (await listOpenOffers(deps, request.params.id)).map(({ offer, order }) => ({
          offer_id: offer.id,
          order_id: offer.orderId,
          expires_at: iso(offer.expiresAt),
          distance_m: offer.distanceM,
          pickup: pickupOf(order),
          dropoff: dropoffOf(order),
          batched_with: offer.batchedWith,
        })),
      }),
    );

    app.post(
      '/api/riders/:id/offers/:offerId/accept',
      { ...self, schema: { tags, summary: 'Accept an offer (idempotent)', security: BEARER, params: OfferParams, response: withErrors({ 200: AcceptResponse }) } },
      async (request) => {
        const result = await acceptOffer(deps, { id: request.params.id, role: 'rider' }, request.params.offerId);
        switch (result.outcome) {
          case 'not_found':
            throw new AppError('OFFER_NOT_FOUND', 'Offer not found');
          case 'unavailable':
            throw new AppError('OFFER_NOT_AVAILABLE', 'This offer has expired or the order was assigned elsewhere');
          case 'accepted':
            return {
              offer_id: result.offer.id,
              order_id: result.order.id,
              status: 'ACCEPTED' as const,
              order: serializeOrder(await viewOf(deps, result.order)),
            };
        }
      },
    );
  };
