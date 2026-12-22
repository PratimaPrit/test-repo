import { sql } from 'drizzle-orm';
import type { NodePgDatabase, NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';

export type Database = NodePgDatabase;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
// Accepted by queries that are safe both inside and outside a transaction.
export type Connection = PgDatabase<NodePgQueryResultHKT>;

// The database clock is the only time authority: offer expiry compares against it, so nothing is stamped from Node.
export const now = sql<Date>`now()`;
export const nowPlusSeconds = (seconds: number) =>
  sql<Date>`now() + make_interval(secs => ${seconds}::double precision)`;
