import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runMigrations() {
  const connStr = process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
  if (!connStr) {
    throw new Error('Missing DATABASE_URL (or DATABASE_MIGRATION_URL). Set it in .env before running db:migrate.');
  }

  const migrationsDir = path.resolve(__dirname, '../../migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const client = new pg.Client({ connectionString: connStr });
  await client.connect();
  try {
    for (const file of files) {
      const sqlText = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      console.log(`Applying migration: ${file}`);
      await client.query(sqlText);
    }
    console.log(`Applied ${files.length} migration(s) successfully.`);
  } finally {
    await client.end();
  }
}

runMigrations().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
