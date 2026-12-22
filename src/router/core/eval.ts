import { randomPointNear, type Point } from '../../common_utils/geo.js';
import { generateId, type UserId } from '../../common_utils/id_type.js';
import { insertRiders } from '../../storage_impl/riders.js';
import { insertUsers } from '../../storage_impl/users.js';
import type { AppState } from '../routes/app.js';

const SPREAD_M = { restaurant: 1000, customer: 3000, rider: 2000 } as const;

type EvalRole = keyof typeof SPREAD_M;

export interface ActorCounts {
  riders: number;
  restaurants: number;
  customers: number;
  near: Point;
  riderCapacity: number;
}

interface Spawned<R extends EvalRole> {
  id: UserId<R>;
  role: R;
  point: Point;
}

export interface CreatedActors {
  riders: Spawned<'rider'>[];
  restaurants: Spawned<'restaurant'>[];
  customers: Spawned<'customer'>[];
}

function spawn<R extends EvalRole>(role: R, count: number, near: Point): Spawned<R>[] {
  return Array.from({ length: count }, () => ({
    id: generateId(role),
    role,
    point: randomPointNear(near, SPREAD_M[role]),
  }));
}

export async function createActors(
  state: Pick<AppState, 'store' | 'locations'>,
  counts: ActorCounts,
): Promise<CreatedActors> {
  const created: CreatedActors = {
    riders: spawn('rider', counts.riders, counts.near),
    restaurants: spawn('restaurant', counts.restaurants, counts.near),
    customers: spawn('customer', counts.customers, counts.near),
  };
  const everyone = [...created.riders, ...created.restaurants, ...created.customers];

  await state.store.transaction(async (tx) => {
    await insertUsers(
      tx,
      everyone.map((actor) => ({
        id: actor.id,
        role: actor.role,
        name: `Eval ${actor.role} ${actor.id.slice(-6)}`,
        email: null,
        passwordHash: null,
        location: actor.point,
        isEval: true,
      })),
    );
    await insertRiders(
      tx,
      created.riders.map((rider) => ({ id: rider.id, capacity: counts.riderCapacity })),
    );
  });

  // riders start online at their spawn point, so dispatch can reach them before their first ping
  await state.locations.pingMany(created.riders);
  return created;
}
