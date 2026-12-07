import type { Queryable } from '../../db/pool.js';

/*
 * Row locks on a business that keep bookings and changes to its opening hours apart.
 *
 * Before opening hours change, the code checks that no active appointment ends up outside the
 * new hours. Without a lock, a booking could be saved between that check and the change.
 * Bookings take a shared lock, so they don't wait for each other. Hours changes take an
 * exclusive lock, so they wait for running bookings and new bookings wait for them.
 * Both locks are released when the transaction ends.
 */

/** Take this inside the transaction that saves an appointment at a time. */
export async function lockForBooking(db: Queryable, businessId: number) {
  await db.query('SELECT 1 FROM businesses WHERE id = $1 FOR SHARE', [businessId]);
}

/** Take this inside the transaction that changes opening hours. */
export async function lockForHoursChange(db: Queryable, businessId: number) {
  await db.query('SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE', [businessId]);
}
