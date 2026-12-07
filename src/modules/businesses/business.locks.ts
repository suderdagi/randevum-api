import type { Queryable } from '../../db/pool.js';

/**
 * Locks the business row until the transaction ends. Everything that changes a business's
 * calendar takes this lock first: bookings, moving an appointment and changes to the opening
 * hours (weekly hours and special days). So for each business these changes happen one at a
 * time, which prevents two problems:
 *
 * - Before opening hours change, the code checks that no active appointment ends up outside the
 *   new hours. Without the lock, a booking could be saved between that check and the change.
 * - When two bookings for the same time insert at the same moment, PostgreSQL's exclusion
 *   constraint check can make each of them wait for the other: a deadlock. PostgreSQL then
 *   cancels one of them, which used to end in a 500 error. Taking turns avoids that.
 *
 * These transactions take a few milliseconds, so waiting for the lock is not noticeable.
 */
export async function lockBusiness(db: Queryable, businessId: number) {
  await db.query('SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE', [businessId]);
}
