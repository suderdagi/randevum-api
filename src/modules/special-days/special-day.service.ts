import { DateTime, Interval } from 'luxon';
import type { z } from 'zod';
import { pool, withTransaction, type Queryable } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { openingHours, workingInterval, type WorkingDay } from '../appointments/availability.js';
import { getOwnedBusiness } from '../businesses/business.service.js';
import type { specialDaySchema, specialDaysQuery } from './special-day.schemas.js';

export interface SpecialDay {
  date: string;
  closed: boolean;
  opensAt: string | null;
  closesAt: string | null;
  note: string | null;
}

// The date is returned as text on purpose: pg would turn a DATE into a JS Date at local
// midnight, which can show up as the previous day once it is serialised in UTC.
const SPECIAL_DAY_COLUMNS = `
  to_char(sd.date, 'YYYY-MM-DD') AS date, sd.opens_at IS NULL AS closed,
  to_char(sd.opens_at, 'HH24:MI') AS "opensAt", to_char(sd.closes_at, 'HH24:MI') AS "closesAt", sd.note`;

async function findSpecialDay(db: Queryable, businessId: number, date: string): Promise<SpecialDay | null> {
  const { rows } = await db.query<SpecialDay>(
    `SELECT ${SPECIAL_DAY_COLUMNS} FROM special_days sd WHERE sd.business_id = $1 AND sd.date = $2`,
    [businessId, date]
  );
  return rows[0] ?? null;
}

async function loadWeeklyHours(db: Queryable, businessId: number, weekday: number): Promise<WorkingDay | null> {
  const { rows } = await db.query<WorkingDay>(
    `SELECT opens_at::text AS "opensAt", closes_at::text AS "closesAt"
     FROM working_hours WHERE business_id = $1 AND weekday = $2`,
    [businessId, weekday]
  );
  return rows[0] ?? null;
}

/** Opening hours of a business on a day (in its timezone), plus the special day if there is one. */
export async function loadOpeningHours(db: Queryable, businessId: number, day: DateTime) {
  const weekly = await loadWeeklyHours(db, businessId, day.weekday);
  const specialDay = await findSpecialDay(db, businessId, day.toISODate()!);
  return { hours: openingHours(weekly, specialDay), specialDay };
}

/**
 * Locks the business row until the transaction ends. Bookings take a shared lock on the same
 * row (see createAppointment), so no booking can be made between checking a day's appointments
 * and changing its hours.
 */
async function lockBusiness(db: Queryable, businessId: number) {
  await db.query('SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE', [businessId]);
}

function assertNotInPast(date: string, timezone: string) {
  if (date < DateTime.now().setZone(timezone).toISODate()!) {
    throw badRequest('Special days can only be changed for today or later');
  }
}

/**
 * Refuses a change if active appointments of that day would end up outside the new hours (all
 * of them when the day is closed). A customer should never be left with a booking on a day the
 * business is closed, so the owner has to cancel those appointments first.
 */
async function assertNoAppointmentsOutside(
  db: Queryable,
  business: { id: number; timezone: string },
  date: string,
  hours: WorkingDay | null
) {
  const day = DateTime.fromISO(date, { zone: business.timezone });
  const { rows } = await db.query<{ id: number; start: Date; end: Date }>(
    `SELECT id, starts_at AS start, ends_at AS "end" FROM appointments
     WHERE business_id = $1 AND status IN ('pending', 'confirmed')
       AND starts_at >= $2 AND starts_at < $3
     ORDER BY starts_at`,
    [business.id, day.toJSDate(), day.plus({ days: 1 }).toJSDate()]
  );

  const open = hours ? workingInterval(date, business.timezone, hours) : null;
  const outside = rows.filter((a) => !open || !open.engulfs(Interval.fromDateTimes(a.start, a.end)));

  if (outside.length > 0) {
    throw conflict(
      'Some active appointments on this day are outside the new hours, cancel them first',
      'APPOINTMENTS_EXIST',
      { appointmentIds: outside.map((a) => a.id) }
    );
  }
}

export async function listSpecialDays(businessId: number, query: z.infer<typeof specialDaysQuery>) {
  const { rows: businesses } = await pool.query<{ timezone: string }>(
    'SELECT timezone FROM businesses WHERE id = $1',
    [businessId]
  );
  if (!businesses[0]) throw notFound('Business');

  // Without `from`, list the days from today on (today in the business's own timezone)
  const from = query.from ?? DateTime.now().setZone(businesses[0].timezone).toISODate();
  const { rows } = await pool.query<SpecialDay>(
    `SELECT ${SPECIAL_DAY_COLUMNS} FROM special_days sd
     WHERE sd.business_id = $1 AND sd.date >= $2 AND ($3::date IS NULL OR sd.date <= $3)
     ORDER BY sd.date`,
    [businessId, from, query.to ?? null]
  );
  return rows;
}

/** Closes the business on `date` or sets different hours for it. Setting a date again replaces it. */
export async function setSpecialDay(
  businessId: number,
  ownerId: number,
  date: string,
  input: z.infer<typeof specialDaySchema>
) {
  return withTransaction(async (client) => {
    const business = await getOwnedBusiness(client, businessId, ownerId);
    assertNotInPast(date, business.timezone);
    await lockBusiness(client, businessId);

    const hours = input.closed ? null : { opensAt: input.opensAt, closesAt: input.closesAt };
    await assertNoAppointmentsOutside(client, business, date, hours);

    const { rows } = await client.query<SpecialDay>(
      `INSERT INTO special_days AS sd (business_id, date, opens_at, closes_at, note)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (business_id, date)
       DO UPDATE SET opens_at = EXCLUDED.opens_at, closes_at = EXCLUDED.closes_at, note = EXCLUDED.note
       RETURNING ${SPECIAL_DAY_COLUMNS}`,
      [businessId, date, hours?.opensAt ?? null, hours?.closesAt ?? null, input.note ?? null]
    );
    return rows[0];
  });
}

/** Removes a special day, so the weekly working hours apply to that date again. */
export async function deleteSpecialDay(businessId: number, ownerId: number, date: string) {
  await withTransaction(async (client) => {
    const business = await getOwnedBusiness(client, businessId, ownerId);
    assertNotInPast(date, business.timezone);
    await lockBusiness(client, businessId);

    if (!(await findSpecialDay(client, businessId, date))) throw notFound('Special day');

    // e.g. a special Sunday opening with bookings can't be removed while Sundays are closed
    const weekday = DateTime.fromISO(date, { zone: business.timezone }).weekday;
    await assertNoAppointmentsOutside(client, business, date, await loadWeeklyHours(client, businessId, weekday));

    await client.query('DELETE FROM special_days WHERE business_id = $1 AND date = $2', [businessId, date]);
  });
}
