import { randomUUID } from 'node:crypto';
import type { Deps } from '../../container.js';
import { insertRiders } from '../../db/query/riders.js';
import { insertUsers } from '../../db/query/users.js';
import type { UserActor } from '../../shared/actor.js';
import { randomPointNear, type Point } from '../../shared/geo.js';

const SPREAD_M = { restaurant: 1000, customer: 3000, rider: 2000 } as const;

type EvalRole = keyof typeof SPREAD_M;

export interface ActorCounts {
  riders: number;
  restaurants: number;
  customers: number;
  near: Point;
  riderCapacity: number;
}

interface Spawned<R extends EvalRole> extends UserActor<R> {
  point: Point;
}

export interface CreatedActors {
  riders: Spawned<'rider'>[];
  restaurants: Spawned<'restaurant'>[];
  customers: Spawned<'customer'>[];
}

function spawn<R extends EvalRole>(role: R, count: number, near: Point): Spawned<R>[] {
  return Array.from({ length: count }, () => ({ id: randomUUID(), role, point: randomPointNear(near, SPREAD_M[role]) }));
}

export async function createActors(deps: Pick<Deps, 'db' | 'locations'>, counts: ActorCounts): Promise<CreatedActors> {
  const created: CreatedActors = {
    riders: spawn('rider', counts.riders, counts.near),
    restaurants: spawn('restaurant', counts.restaurants, counts.near),
    customers: spawn('customer', counts.customers, counts.near),
  };
  const everyone = [...created.riders, ...created.restaurants, ...created.customers];

  await deps.db.tx(async (tx) => {
    await insertUsers(
      tx,
      everyone.map((actor) => ({
        id: actor.id,
        role: actor.role,
        name: `Eval ${actor.role} ${actor.id.slice(0, 8)}`,
        lat: actor.point.lat,
        lng: actor.point.lng,
        isEval: true,
      })),
    );
    await insertRiders(
      tx,
      created.riders.map((rider) => ({ userId: rider.id, capacity: counts.riderCapacity, activeCount: 0, reservedCount: 0 })),
    );
  });

  // riders start online at their spawn point, so dispatch can reach them before their first ping
  await deps.locations.pingMany(created.riders);
  return created;
}
