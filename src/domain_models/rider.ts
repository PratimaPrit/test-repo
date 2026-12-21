import type { RiderId } from '../common_utils/id_type.js';
import type * as storage from '../drizzle_models/schema/riders.js';

// The dispatch view of a rider user: how many orders they may carry and how many slots are taken.
export interface Rider {
  id: RiderId;
  capacity: number;
  // orders assigned and not yet delivered
  activeCount: number;
  // slots held by offers the rider has not answered yet
  reservedCount: number;
}

export type RiderNew = Pick<Rider, 'id' | 'capacity'>;

export function riderFromStorage(row: storage.Rider): Rider {
  const { userId, ...rest } = row;
  return { id: userId, ...rest };
}

export function riderToStorageNew(rider: RiderNew): storage.RiderNew {
  return { userId: rider.id, capacity: rider.capacity, activeCount: 0, reservedCount: 0 };
}
