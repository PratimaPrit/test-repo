import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase, type NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import { migrate as applyMigrations } from 'drizzle-orm/node-postgres/migrator';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import pg from 'pg';
import type { Config } from '../config.js';

export type Database = NodePgDatabase;
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
// Accepted by queries that are safe both inside and outside a transaction.
export type Executor = PgDatabase<NodePgQueryResultHKT>;

// The database clock is the only time authority: offer expiry compares against it, so nothing is stamped from Node.
export const now = sql<Date>`now()`;
export const nowPlusSeconds = (seconds: number) => sql<Date>`now() + make_interval(secs => ${seconds}::double precision)`;

const MIGRATION_LOCK = 727274;
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
const RETRYABLE_STATES: ReadonlySet<string> = new Set(['40P01', '55P03']);

export function pgErrorOf(err: unknown): pg.DatabaseError | undefined {
  for (let e = err; e instanceof Error; e = e.cause) {
    if (e instanceof pg.DatabaseError) return e;
  }
  return undefined;
}

const outboxWriters = new WeakSet<Tx>();
export const markOutboxWrite = (tx: Tx) => void outboxWriters.add(tx);

export interface Db {
  readonly orm: Database;
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  onOutboxCommit(listener: () => void): void;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function connectDb(config: Pick<Config, 'DATABASE_URL' | 'PG_POOL_MAX'>): Db {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: config.PG_POOL_MAX });
  const orm = drizzle(pool);
  let notify = () => {};

  async function attempt<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let wroteOutbox = false;
    const result = await orm.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '3s'`);
      const value = await fn(tx);
      wroteOutbox = outboxWriters.has(tx);
      return value;
    });
    if (wroteOutbox) notify();
    return result;
  }

  return {
    orm,
    async tx(fn) {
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
      await orm.execute(sql`select 1`);
    },
    close: () => pool.end(),
  };
}

export async function migrate(config: Pick<Config, 'DATABASE_URL'>): Promise<void> {
  const client = new pg.Client({ connectionString: config.DATABASE_URL });
  await client.connect();
  const orm = drizzle(client);
  try {
    // session-level lock: api and worker roles boot together and must not both run the same migration
    await orm.execute(sql`select pg_advisory_lock(${MIGRATION_LOCK})`);
    await applyMigrations(orm, { migrationsFolder: MIGRATIONS_DIR });
  } finally {
    await client.end();
  }
}
