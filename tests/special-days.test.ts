import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, createBusinessWithService, pool, registerUser, resetDatabase, slot } from './helpers.js';

beforeEach(resetDatabase);
afterAll(() => pool.end());

/** The local date (YYYY-MM-DD) of a time returned by `slot()` */
const dateOf = (startsAt: string) => startsAt.slice(0, 10);

async function setup() {
  const data = await createBusinessWithService(); // open 09:00-18:00 every day
  const customer = await registerUser('customer');
  const path = `/api/v1/businesses/${data.business.id}/special-days`;

  const setDay = (date: string, body: object, token = data.owner.token) =>
    api().put(`${path}/${date}`).set('Authorization', `Bearer ${token}`).send(body);
  const removeDay = (date: string) => api().delete(`${path}/${date}`).set('Authorization', `Bearer ${data.owner.token}`);
  const availability = async (date: string) => {
    const res = await api()
      .get(`/api/v1/businesses/${data.business.id}/availability?serviceId=${data.service.id}&date=${date}`)
      .expect(200);
    return res.body;
  };
  const book = (startsAt: string) =>
    api()
      .post('/api/v1/appointments')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ serviceId: data.service.id, startsAt });
  const cancel = (appointmentId: number) =>
    api()
      .patch(`/api/v1/appointments/${appointmentId}/status`)
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ status: 'cancelled' })
      .expect(200);

  return { ...data, customer, path, setDay, removeDay, availability, book, cancel };
}

describe('special days', () => {
  it('closes the business for the whole day', async () => {
    const { setDay, availability, book } = await setup();
    const date = dateOf(slot(3, 10));

    const res = await setDay(date, { closed: true, note: 'Kurban Bayramı' }).expect(200);
    expect(res.body).toEqual({ date, closed: true, opensAt: null, closesAt: null, note: 'Kurban Bayramı' });

    const day = await availability(date);
    expect(day.slots).toEqual([]);
    expect(day.specialDay).toMatchObject({ closed: true, note: 'Kurban Bayramı' });

    await book(slot(3, 10)).expect(400);
  });

  it('uses special hours instead of the weekly ones', async () => {
    const { setDay, availability, book } = await setup();
    const date = dateOf(slot(3, 10));

    // Half day: 09:00-13:00 instead of 09:00-18:00
    await setDay(date, { closed: false, opensAt: '09:00', closesAt: '13:00', note: 'Arife' }).expect(200);

    const { slots } = await availability(date);
    expect(slots.at(-1)).toBe(slot(3, 12, 30)); // the last 30 minute slot that ends by 13:00

    await book(slot(3, 14)).expect(400);
    await book(slot(3, 12, 30)).expect(201);
  });

  it('refuses to hide existing bookings', async () => {
    const { setDay, book, cancel } = await setup();
    const date = dateOf(slot(3, 10));
    const { body: appointment } = await book(slot(3, 15)).expect(201);

    const closing = await setDay(date, { closed: true }).expect(409);
    expect(closing.body.error).toMatchObject({
      code: 'APPOINTMENTS_EXIST',
      details: { appointmentIds: [appointment.id] },
    });
    await setDay(date, { closed: false, opensAt: '09:00', closesAt: '13:00' }).expect(409); // 15:00 is outside

    // Shorter hours that still contain the booking are fine
    await setDay(date, { closed: false, opensAt: '12:00', closesAt: '18:00' }).expect(200);

    await cancel(appointment.id);
    await setDay(date, { closed: true }).expect(200);
  });

  it('does not remove a special day that bookings depend on', async () => {
    const { setDay, removeDay, book, cancel } = await setup();
    const date = dateOf(slot(3, 10));

    // Open until 21:00 that day and take a booking after the normal closing time
    await setDay(date, { closed: false, opensAt: '09:00', closesAt: '21:00' }).expect(200);
    const { body: appointment } = await book(slot(3, 19)).expect(201);

    const res = await removeDay(date).expect(409);
    expect(res.body.error.code).toBe('APPOINTMENTS_EXIST');

    await cancel(appointment.id);
    await removeDay(date).expect(204);
  });

  it('lists upcoming special days in date order and deletes them', async () => {
    const { path, setDay, removeDay } = await setup();
    const sooner = dateOf(slot(5, 10));
    const later = dateOf(slot(10, 10));

    await setDay(later, { closed: true }).expect(200);
    await setDay(sooner, { closed: true }).expect(200);
    await setDay(sooner, { closed: false, opensAt: '10:00', closesAt: '14:00' }).expect(200); // replaces it

    const list = await api().get(path).expect(200);
    expect(list.body).toEqual([
      { date: sooner, closed: false, opensAt: '10:00', closesAt: '14:00', note: null },
      { date: later, closed: true, opensAt: null, closesAt: null, note: null },
    ]);

    const fromLater = await api().get(`${path}?from=${dateOf(slot(6, 10))}`).expect(200);
    expect(fromLater.body.map((day: { date: string }) => day.date)).toEqual([later]);

    await removeDay(sooner).expect(204);
    await removeDay(sooner).expect(404);
    expect((await api().get(path).expect(200)).body).toHaveLength(1);
  });

  it('only lets the owner of the business change special days', async () => {
    const { setDay, customer } = await setup();
    const otherOwner = await registerUser('owner');
    const date = dateOf(slot(3, 10));

    await setDay(date, { closed: true }, otherOwner.token).expect(403);
    await setDay(date, { closed: true }, customer.token).expect(403);
  });

  it('validates the date and the hours', async () => {
    const { setDay } = await setup();
    const date = dateOf(slot(3, 10));

    await setDay(date, { closed: false }).expect(400); // hours missing
    await setDay(date, { closed: false, opensAt: '14:00', closesAt: '10:00' }).expect(400);
    await setDay('2026-02-30', { closed: true }).expect(400); // not a real date
    await setDay(dateOf(slot(-1, 10)), { closed: true }).expect(400); // in the past
  });

  it('never lets a booking and closing the same day both succeed', async () => {
    const { setDay, book } = await setup();

    // Send both at the same time: whichever runs first wins and the other one is refused
    for (let daysAhead = 1; daysAhead <= 5; daysAhead++) {
      const startsAt = slot(daysAhead, 11);
      const [booking, closing] = await Promise.all([book(startsAt), setDay(dateOf(startsAt), { closed: true })]);

      expect([
        [201, 409],
        [400, 200],
      ]).toContainEqual([booking.status, closing.status]);
    }
  });
});
