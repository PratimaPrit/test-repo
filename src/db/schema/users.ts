import { boolean, doublePrecision, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import type { Role } from '../../shared/enums.js';
import { instant } from './columns.js';

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  role: text('role').$type<Role>().notNull(),
  name: text('name').notNull(),
  email: text('email').unique('users_email_unique'),
  passwordHash: text('password_hash'),
  lat: doublePrecision('lat'),
  lng: doublePrecision('lng'),
  isEval: boolean('is_eval').notNull(),
  createdAt: instant('created_at').notNull(),
});

export type UserRow = typeof users.$inferSelect;
export type NewUser = Omit<typeof users.$inferInsert, 'createdAt'>;
