import { numeric, timestamp, varchar } from 'drizzle-orm/pg-core';
import { ID_MAX_LENGTH, type Id, type IdKind } from '../../common_utils/id_type.js';

export const instant = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
export const money = (name: string) => numeric(name, { precision: 12, scale: 2, mode: 'number' });
// An id column carries the kind of id it holds, so rows, inserts and predicates are checked against it.
export const idOf = <K extends IdKind>(name: string) => varchar(name, { length: ID_MAX_LENGTH }).$type<Id<K>>();
