import { DateTime } from 'luxon';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, createBusinessWithService, pool, registerUser, resetDatabase, slot } from './helpers.js';

beforeEach(resetDatabase);
afterAll(() => pool.end());

type Hours = { opensAt: string; closesAt: string } | null;

/** ISO weekday (1 = Monday) of a time returned by `slot()` */
const weekdayOf = (startsAt: string) => DateTime.fromISO(startsAt, { setZone: true }).weekday;

/** Weekly hours: 09:00-18:00 every day, except the given weekdays (null = closed) */
function week(changes: Record<number, Hours> = {}) {
  return [1, 2, 3, 4, 5, 6, 7].flatMap((weekday) => {
    const hours = weekday in changes ? changes[weekday] : { opensAt: '09:00', closesAt: '18:00' };
    return hours ? [{ weekday, ...hours }] : [];
  });
}

async function setup() {
  const data = await createBusinessWithService(); // open 09:00-18:00 every day
  const customer = await registerUser('customer');
  const auth = (user: { token: string }) => ({ Authorization: `Bearer ${user.token}` });

  const setHours = (hours: object[]) =>
    api().put(`/api/v1/businesses/${data.business.id}/working-hours`).set(auth(data.owner)).send(hours);
  const setSpecialDay = (date: string, body: object) =>
    api().put(`/api/v1/businesses/${data.business.id}/special-days/${date}`).set(auth(data.owner)).send(body);
  const book = (startsAt: string) =>
    api().post('/api/v1/appointments').set(auth(customer)).send({ serviceId: data.service.id, startsAt });
  const cancel = (appointmentId: number) =>
    api()
      .patch(`/api/v1/appointments/${appointmentId}/status`)
      .set(auth(customer))
      .send({ status: 'cancelled' })
      .expect(200);

  return { ...data, customer, setHours, setSpecialDay, book, cancel };
}

describe('changing working hours', () => {
  it('refuses new hours that would leave upcoming bookings outside them', async () => {
    const { setHours, book, cancel } = await setup();
    const startsAt = slot(3, 15);
    const weekday = weekdayOf(startsAt);
    const { body: appointment } = await book(startsAt).expect(201);

    const shorter = await setHours(week({ [weekday]: { opensAt: '09:00', closesAt: '13:00' } })).expect(409);
    expect(shorter.body.error).toMatchObject({
      code: 'APPOINTMENTS_EXIST',
      details: { appointmentIds: [appointment.id] },
    });
    await setHours(week({ [weekday]: null })).expect(409); // closed on that weekday

    // Hours that still contain 15:00-15:30 are fine
    await setHours(week({ [weekday]: { opensAt: '12:00', closesAt: '18:00' } })).expect(200);

    await cancel(appointment.id);
    await setHours(week({ [weekday]: null })).expect(200);
  });

  it('ignores bookings on dates that have a special day', async () => {
    // A special day replaces the weekly hours on its date, so weekly changes don't affect it
    const { setHours, setSpecialDay, book } = await setup();
    const startsAt = slot(3, 19);
    await setSpecialDay(startsAt.slice(0, 10), { closed: false, opensAt: '09:00', closesAt: '21:00' }).expect(200);
    await book(startsAt).expect(201); // 19:00 is after the weekly closing time

    await setHours(week({ [weekdayOf(startsAt)]: null })).expect(200);
  });

  it('ignores appointments in the past', async () => {
    const { setHours, book } = await setup();
    const startsAt = slot(7, 10);
    const { body: appointment } = await book(startsAt).expect(201);
    // Move it two weeks back: same weekday, but a week ago
    await pool.query(
      `UPDATE appointments
       SET starts_at = starts_at - interval '14 days', ends_at = ends_at - interval '14 days'
       WHERE id = $1`,
      [appointment.id]
    );

    await setHours(week({ [weekdayOf(startsAt)]: null })).expect(200);
  });

  it('never lets a booking and new hours that exclude it both succeed', async () => {
    const { setHours, book } = await setup();

    // Send both at the same time: whichever runs first wins and the other one is refused
    for (let daysAhead = 1; daysAhead <= 5; daysAhead++) {
      const startsAt = slot(daysAhead, 16);
      const [booking, change] = await Promise.all([
        book(startsAt),
        setHours(week({ [weekdayOf(startsAt)]: { opensAt: '09:00', closesAt: '12:00' } })),
      ]);

      expect([
        [201, 409],
        [400, 200],
      ]).toContainEqual([booking.status, change.status]);
    }
  });
});
