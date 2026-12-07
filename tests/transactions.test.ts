import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { withTransaction } from '../src/db/pool.js';
import { pool, registerUser, resetDatabase } from './helpers.js';

beforeEach(resetDatabase);
afterAll(() => pool.end());

describe('withTransaction', () => {
  it('runs a transaction again when PostgreSQL cancels it to break a deadlock', async () => {
    const [first, second] = [await registerUser(), await registerUser()];
    let attempts = 0;
    let lockedFirstRow = 0;
    let bothLocked!: () => void;
    const bothHaveFirstLock = new Promise<void>((resolve) => (bothLocked = resolve));

    // Two transactions lock the same two rows in opposite order, so each waits for the other
    const lockRows = (a: number, b: number) =>
      withTransaction(async (client) => {
        attempts += 1;
        await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [a]);
        if (++lockedFirstRow === 2) bothLocked();
        await bothHaveFirstLock; // only waits on the first attempts, so they surely deadlock
        await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [b]);
        await client.query('UPDATE users SET full_name = full_name || $2 WHERE id = $1', [a, '!']);
        return 'done';
      });

    const results = await Promise.all([lockRows(first.id, second.id), lockRows(second.id, first.id)]);

    expect(results).toEqual(['done', 'done']);
    expect(attempts).toBe(3); // PostgreSQL cancelled one of them once, the retry succeeded

    // Each transaction's update was saved exactly once: the cancelled attempt left nothing behind
    const { rows } = await pool.query('SELECT full_name AS "fullName" FROM users ORDER BY id');
    expect(rows).toEqual([{ fullName: `${first.fullName}!` }, { fullName: `${second.fullName}!` }]);
  });

  it('does not retry other errors', async () => {
    let attempts = 0;
    const failing = withTransaction(async () => {
      attempts += 1;
      throw new Error('boom');
    });

    await expect(failing).rejects.toThrow('boom');
    expect(attempts).toBe(1);
  });

  it('gives up after three deadlocks in a row', async () => {
    let attempts = 0;
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    const failing = withTransaction(async () => {
      attempts += 1;
      throw deadlock;
    });

    await expect(failing).rejects.toBe(deadlock);
    expect(attempts).toBe(3);
  });
});
