import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { getEnv } from '../env.js';
import * as schema from './schema.js';

const { Pool } = pg;

export type LeadPulseDb = NodePgDatabase<typeof schema>;

let pool: pg.Pool | null = null;
let dbInstance: LeadPulseDb | null = null;

export function getPool(): pg.Pool {
  if (pool) return pool;
  const env = getEnv();
  pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  return pool;
}

/**
 * Privileged DB handle used ONLY for auth bootstrap/session lookup and DDL/system jobs.
 * Never use for tenant-scoped data queries — always use withTenantDb() instead!
 */
export function getSystemDb(): LeadPulseDb {
  if (dbInstance) return dbInstance;
  dbInstance = drizzle(getPool(), { schema });
  return dbInstance;
}

export interface TenantContext {
  userId: string;
  workspaceId: string;
}

/**
 * Executes a callback inside a PostgreSQL transaction with:
 *   1. SET LOCAL ROLE leadpulse_app (non-superuser, NOBYPASSRLS)
 *   2. app.current_user_id and app.current_workspace_id scoped to the transaction
 *
 * This guarantees PostgreSQL Row-Level Security (RLS) is strictly enforced on every query.
 */
export async function withTenantDb<T>(
  ctx: TenantContext,
  fn: (tx: LeadPulseDb) => Promise<T>
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE leadpulse_app');
    await client.query('SET LOCAL search_path = lp_v2');
    await client.query('SELECT set_config($1, $2, true), set_config($3, $4, true)', [
      'app.current_user_id',
      ctx.userId,
      'app.current_workspace_id',
      ctx.workspaceId,
    ]);
    const txDb = drizzle(client, { schema });
    const result = await fn(txDb);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function checkDbHealth(): Promise<boolean> {
  try {
    const res = await getSystemDb().execute(sql`SELECT 1 AS ok`);
    return Array.isArray(res.rows) && res.rows.length > 0;
  } catch {
    return false;
  }
}

export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
    dbInstance = null;
  }
}
