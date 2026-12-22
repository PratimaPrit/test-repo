import type { Connection, Transaction } from '../drizzle_models/lib.js';
import * as query from '../drizzle_models/query/offers.js';
import type { LockedOffer, Offer, OfferNew } from '../domain_models/offer.js';
import { orderFromStorage } from '../domain_models/order.js';
import { many } from './utils.js';

// The offer row and the domain offer have the same shape, so these are typed bindings: the annotation is
// the compile-time check that storage still satisfies the domain model.
type Find<A extends unknown[], R> = (conn: Connection, ...args: A) => Promise<R>;
type Write<A extends unknown[], R> = (tx: Transaction, ...args: A) => Promise<R>;

export const findOffer: Find<[offerId: OfferId], Offer | undefined> = query.findOffer;
export const lockOffer: Write<[offerId: OfferId], LockedOffer> = query.lockOffer;
export const insertOffer: Write<[offer: OfferNew, ttlMs: number], Offer> = query.insertOffer;
export const expirePendingOffer: Write<[offerId: OfferId, mode: 'due' | 'force'], Offer | undefined> =
  query.expirePendingOffer;
export const cancelPendingOffers: Write<[orderId: OrderId], Offer[]> = query.cancelPendingOffers;

export const findOpenOffersOfRider = many(query.findOpenOffersOfRider, ({ offer, order }) => ({
  offer,
  order: orderFromStorage(order),
}));

export {
  countExpiredOffers,
  countPendingOffersOfRider,
  findDuePendingOffers,
  findPendingOffersOfRider,
  hasPendingOffer,
  resolveOffer,
  roundHasOffers,
} from '../drizzle_models/query/offers.js';
import type { OfferId, OrderId } from '../common_utils/id_type.js';
