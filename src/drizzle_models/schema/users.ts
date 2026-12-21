import { boolean, doublePrecision, pgTable, text } from 'drizzle-orm/pg-core';
import type { Role } from '../../common_enums/enums.js';
import { idOf, instant } from './columns.js';

export const users = pgTable('users', {
  id: idOf<Role>('id').primaryKey(),
  role: text('role').$type<Role>().notNull(),
  name: text('name').notNull(),
  email: text('email').unique('users_email_unique'),
  passwordHash: text('password_hash'),
  lat: doublePrecision('lat'),
  lng: doublePrecision('lng'),
  isEval: boolean('is_eval').notNull(),
  createdAt: instant('created_at').notNull(),
});

export type User = typeof users.$inferSelect;
export type UserNew = Omit<typeof users.$inferInsert, 'createdAt'>;
