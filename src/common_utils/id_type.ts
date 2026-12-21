import { randomBytes } from 'node:crypto';
import type { Role } from '../common_enums/enums.js';

// What an id can identify. The kind is also the prefix of a generated id: `rider_…`, `order_…`.
// A user id takes the user's role, so the id alone says which kind of actor it names.
export type IdKind = Role | 'order' | 'offer' | 'batch' | 'evt' | 'req';

declare const idKind: unique symbol;

// A string known to be an id of one kind. The kind exists only for the compiler: an OrderId cannot be passed
// where a RiderId is expected, and a plain string cannot be passed as either.
export type Id<K extends IdKind> = string & { readonly [idKind]: K };

export type UserId<R extends Role = Role> = Id<R>;
export type CustomerId = Id<'customer'>;
export type RestaurantId = Id<'restaurant'>;
export type RiderId = Id<'rider'>;
export type OrderId = Id<'order'>;
export type OfferId = Id<'offer'>;
export type BatchId = Id<'batch'>;

export const ID_MAX_LENGTH = 64;
// What any id may contain, whether generated here or sent by a client. The prefix is not part of the rule:
// a well-formed id of the wrong kind reaches the lookup and is simply not found.
export const ID_PATTERN = `^[A-Za-z0-9_-]{1,${ID_MAX_LENGTH}}$`;

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BODY_LENGTH = 20;

// `<kind>_<20 random letters and digits>`, about 119 bits from the system random source.
export function generateId<K extends IdKind>(kind: K): Id<K> {
  let body = '';
  while (body.length < BODY_LENGTH) {
    for (const byte of randomBytes(BODY_LENGTH)) {
      // six bits give 0..63; the two values past the alphabet are dropped so every character stays equally likely
      const at = byte & 63;
      if (at < ALPHABET.length && body.length < BODY_LENGTH) body += ALPHABET[at];
    }
  }
  return `${kind}_${body}` as Id<K>;
}
