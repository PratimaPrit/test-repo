import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  // a glob, not the folder: drizzle-kit loads every file it is given and the folder also holds AGENTS.md
  schema: './src/drizzle_models/schema/*.ts',
  out: './migrations',
});
