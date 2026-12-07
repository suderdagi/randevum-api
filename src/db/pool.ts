import pg from 'pg';
import { env } from '../config/env.js';

// Return NUMERIC columns (prices) as numbers instead of strings
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (value) => Number(value));

export const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });

export type Queryable = Pick<pg.PoolClient, 'query'>;

// PostgreSQL error code when it cancels a transaction to break a deadlock
const DEADLOCK_DETECTED = '40P01';
const MAX_ATTEMPTS = 3;

const isDeadlock = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === DEADLOCK_DETECTED;

/**
 * Runs `fn` inside a transaction and rolls back if it throws.
 *
 * If PostgreSQL cancels the transaction to break a deadlock, `fn` runs again in a new one (up to
 * 3 attempts in total). Two writes that check the appointments_no_overlap constraint at the same
 * moment can wait for each other, e.g. an owner confirming an appointment while a customer books
 * an overlapping time. On the retry the other write has finished, so the request gets its real
 * answer (such as 409 SLOT_TAKEN) instead of a 500.
 * Retrying is safe because `fn` only changes the database, and the rollback undoes all of it.
 */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runInTransaction(fn);
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isDeadlock(error)) throw error;
    }
  }
}

async function runInTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
