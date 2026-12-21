import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate as applyMigrations } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import type { Database, Transaction } from '../../drizzle_models/lib.js';
import type { Settings } from '../../router/configs/settings.js';

// core holds transaction handles but never names the ORM: these are its only view of the database layer
export type { Connection, Transaction } from '../../drizzle_models/lib.js';

const MIGRATION_LOCK = 727274;
const MIGRATIONS_DIR = fileURLToPath(new URL('../../../migrations', import.meta.url));
// deadlock detected, lock timeout: safe to run the whole transaction once more
const RETRYABLE_STATES: ReadonlySet<string> = new Set(['40P01', '55P03']);

export function pgErrorOf(err: unknown): pg.DatabaseError | undefined {
  for (let e = err; e instanceof Error; e = e.cause) {
    if (e instanceof pg.DatabaseError) return e;
  }
  return undefined;
}

const outboxWriters = new WeakSet<Transaction>();
export const markOutboxWrite = (tx: Transaction) => void outboxWriters.add(tx);

export interface Store {
  readonly conn: Database;
  transaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T>;
  onOutboxCommit(listener: () => void): void;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function connectStore(conf: Pick<Settings, 'DATABASE_URL' | 'PG_POOL_MAX'>): Store {
  const pool = new pg.Pool({ connectionString: conf.DATABASE_URL.expose(), max: conf.PG_POOL_MAX });
  const conn = drizzle(pool);
  let notify = () => {};

  async function attempt<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    let wroteOutbox = false;
    const result = await conn.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '3s'`);
      const value = await fn(tx);
      wroteOutbox = outboxWriters.has(tx);
      return value;
    });
    if (wroteOutbox) notify();
    return result;
  }

  return {
    conn,
    async transaction(fn) {
      try {
        return await attempt(fn);
      } catch (err) {
        const state = pgErrorOf(err)?.code;
        if (state === undefined || !RETRYABLE_STATES.has(state)) throw err;
        return attempt(fn);
      }
    },
    onOutboxCommit(listener) {
      notify = listener;
    },
    async ping() {
      await conn.execute(sql`select 1`);
    },
    close: () => pool.end(),
  };
}

export async function migrate(conf: Pick<Settings, 'DATABASE_URL'>): Promise<void> {
  const client = new pg.Client({ connectionString: conf.DATABASE_URL.expose() });
  await client.connect();
  const conn = drizzle(client);
  try {
    // session-level lock: api and worker roles boot together and must not both run the same migration
    await conn.execute(sql`select pg_advisory_lock(${MIGRATION_LOCK})`);
    await applyMigrations(conn, { migrationsFolder: MIGRATIONS_DIR });
  } finally {
    await client.end();
  }
}
