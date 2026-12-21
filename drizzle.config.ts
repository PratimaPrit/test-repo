import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  // a glob, not the folder: drizzle-kit loads every file it is given, and only the .ts files are tables
  schema: './src/drizzle_models/schema/*.ts',
  out: './migrations',
});
