import type { Connection } from '../drizzle_models/lib.js';
import * as query from '../drizzle_models/query/riders.js';
import { riderFromStorage, riderToStorageNew, type RiderNew } from '../domain_models/rider.js';
import { many, optional } from './utils.js';

export const findRider = optional(query.findRider, riderFromStorage);
export const findEligibleRiders = many(query.findEligibleRiders, riderFromStorage);

export function insertRiders(conn: Connection, riders: readonly RiderNew[]): Promise<void> {
  return query.insertRiders(conn, riders.map(riderToStorageNew));
}

// slot accounting returns no model, so the queries are the interface
export {
  confirmSlot,
  countRidersWithFreeSlot,
  finishActive,
  releaseSlot,
  reserveSlot,
} from '../drizzle_models/query/riders.js';
