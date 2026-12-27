import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './server/src/db/schema.ts',
  out: './server/migrations',
  dialect: 'postgresql',
  schemaFilter: ['lp_v2'],
  dbCredentials: {
    url: process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL || '',
  },
  strict: true,
  verbose: true,
});
