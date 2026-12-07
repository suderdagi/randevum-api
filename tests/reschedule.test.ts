import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, createBusinessWithService, pool, registerUser, resetDatabase, slot } from './helpers.js';

beforeEach(resetDatabase);
afterAll(() => pool.end());

/** The API returns times in UTC, `slot()` gives them in Istanbul time */
const utc = (time: string) => new Date(time).toISOString();

type User = { token: string };

async function setup() {
  const data = await createBusinessWithService(); // open 09:00-18:00 every day, 30 minute service
  const customer = await registerUser('customer');
  const auth = (user: User) => ({ Authorization: `Bearer ${user.token}` });

  const book = (startsAt: string, user: User = customer) =>
    api().post('/api/v1/appointments').set(auth(user)).send({ serviceId: data.service.id, startsAt });
  const reschedule = (appointmentId: number, startsAt: string, user: User = customer) =>
    api().post(`/api/v1/appointments/${appointmentId}/reschedule`).set(auth(user)).send({ startsAt });
  const setStatus = (appointmentId: number, status: string, user: User) =>
    api().patch(`/api/v1/appointments/${appointmentId}/status`).set(auth(user)).send({ status }).expect(200);
  const freeSlots = async (date: string) => {
    const res = await api()
      .get(`/api/v1/businesses/${data.business.id}/availability?serviceId=${data.service.id}&date=${date}`)
      .expect(200);
    return (res.body.slots as string[]).map(utc);
  };

  return { ...data, customer, auth, book, reschedule, setStatus, freeSlots };
}

describe('rescheduling', () => {
  it('moves an appointment to a free slot and frees the old one', async () => {
    const { book, reschedule, freeSlots } = await setup();
    const { body: appointment } = await book(slot(2, 10)).expect(201);

    const res = await reschedule(appointment.id, slot(2, 14)).expect(200);
    expect(res.body).toMatchObject({ id: appointment.id, startsAt: utc(slot(2, 14)), endsAt: utc(slot(2, 14, 30)) });

    const slots = await freeSlots(slot(2, 10).slice(0, 10));
    expect(slots).toContain(utc(slot(2, 10)));
    expect(slots).not.toContain(utc(slot(2, 14)));

    const other = await registerUser('customer');
    await book(slot(2, 10), other).expect(201); // the old time can be booked again
  });

  it('can move an appointment by less than its own length', async () => {
    // 10:00-10:30 → 10:15-10:45 overlaps the old time, which must not count as a clash
    const { book, reschedule } = await setup();
    const { body: appointment } = await book(slot(2, 10)).expect(201);

    const res = await reschedule(appointment.id, slot(2, 10, 15)).expect(200);
    expect(res.body.startsAt).toBe(utc(slot(2, 10, 15)));
  });

  it('keeps the old time when the new one is taken', async () => {
    const { customer, auth, book, reschedule } = await setup();
    const { body: appointment } = await book(slot(2, 10)).expect(201);
    await book(slot(2, 14), await registerUser('customer')).expect(201);

    const res = await reschedule(appointment.id, slot(2, 14, 15)).expect(409); // overlaps 14:00-14:30
    expect(res.body.error.code).toBe('SLOT_TAKEN');

    const mine = await api().get('/api/v1/appointments/me').set(auth(customer)).expect(200);
    expect(mine.body[0]).toMatchObject({ id: appointment.id, startsAt: utc(slot(2, 10)) });
  });

  it('checks the new time like a new booking', async () => {
    const { owner, business, auth, book, reschedule } = await setup();
    const { body: appointment } = await book(slot(2, 10)).expect(201);

    await reschedule(appointment.id, slot(2, 8)).expect(400); // before opening
    await reschedule(appointment.id, slot(2, 10, 10)).expect(400); // not on a 15 minute step
    await reschedule(appointment.id, slot(-1, 10)).expect(400); // in the past
    await reschedule(appointment.id, slot(61, 10)).expect(400); // beyond the 60 day booking window

    const holiday = slot(4, 10);
    await api()
      .put(`/api/v1/businesses/${business.id}/special-days/${holiday.slice(0, 10)}`)
      .set(auth(owner))
      .send({ closed: true })
      .expect(200);
    await reschedule(appointment.id, holiday).expect(400);
  });

  it('sends a confirmed appointment back to pending when the customer picks a new time', async () => {
    const { owner, book, reschedule, setStatus } = await setup();
    const { body: appointment } = await book(slot(2, 10)).expect(201);
    await setStatus(appointment.id, 'confirmed', owner);

    // Same time: nothing changes
    expect((await reschedule(appointment.id, slot(2, 10)).expect(200)).body.status).toBe('confirmed');

    // New time: the owner has to confirm it again
    expect((await reschedule(appointment.id, slot(2, 11)).expect(200)).body.status).toBe('pending');

    // The owner's own changes don't need confirming
    await setStatus(appointment.id, 'confirmed', owner);
    expect((await reschedule(appointment.id, slot(2, 12), owner).expect(200)).body.status).toBe('confirmed');
  });

  it('applies the cancellation deadline to customers only', async () => {
    const { owner, book, reschedule } = await setup();
    const { body: appointment } = await book(slot(1, 9)).expect(201);
    // Make it start in 1 hour, inside the business's 2 hour deadline
    await pool.query(
      "UPDATE appointments SET starts_at = now() + interval '1 hour', ends_at = now() + interval '90 minutes' WHERE id = $1",
      [appointment.id]
    );

    const res = await reschedule(appointment.id, slot(3, 10)).expect(403);
    expect(res.body.error.message).toContain('2 hours');

    await reschedule(appointment.id, slot(3, 10), owner).expect(200);
  });

  it('hides the appointment from everyone except its customer and the owner', async () => {
    const { book, reschedule } = await setup();
    const { body: appointment } = await book(slot(2, 10)).expect(201);

    await reschedule(appointment.id, slot(2, 11), await registerUser('customer')).expect(404);
    await reschedule(appointment.id, slot(2, 11), await registerUser('owner')).expect(404);
  });

  it('does not move cancelled appointments', async () => {
    const { customer, book, reschedule, setStatus } = await setup();
    const { body: appointment } = await book(slot(2, 10)).expect(201);
    await setStatus(appointment.id, 'cancelled', customer);

    const res = await reschedule(appointment.id, slot(2, 11)).expect(409);
    expect(res.body.error.code).toBe('NOT_ACTIVE');
  });

  it('never gives the same slot to a booking and a reschedule', async () => {
    const { book, reschedule } = await setup();
    const other = await registerUser('customer');

    // Send both at the same time: exactly one of them gets 15:00
    for (let daysAhead = 1; daysAhead <= 3; daysAhead++) {
      const { body: appointment } = await book(slot(daysAhead, 10)).expect(201);
      const target = slot(daysAhead, 15);
      const [booking, moving] = await Promise.all([book(target, other), reschedule(appointment.id, target)]);

      expect([
        [201, 409],
        [409, 200],
      ]).toContainEqual([booking.status, moving.status]);
    }
  });
});
