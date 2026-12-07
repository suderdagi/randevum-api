import { DateTime } from 'luxon';
import type { z } from 'zod';
import { pool, withTransaction, type Queryable } from '../../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { toOffset } from '../../lib/validation.js';
import { lockBusiness } from '../businesses/business.locks.js';
import { getOwnedBusiness } from '../businesses/business.service.js';
import { loadOpeningHours } from '../special-days/special-day.service.js';
import { availableSlots, isWithinWorkingHours, MAX_DAYS_AHEAD } from './availability.js';
import { canTransition, type Actor } from './transitions.js';
import type {
  AppointmentStatus,
  businessAppointmentsQuery,
  createAppointmentSchema,
  myAppointmentsQuery,
} from './appointment.schemas.js';

/** Statuses that hold a time slot (the same ones the appointments_no_overlap constraint covers) */
const ACTIVE_STATUSES: AppointmentStatus[] = ['pending', 'confirmed'];

const APPOINTMENT_COLUMNS = `
  a.id, a.business_id AS "businessId", a.service_id AS "serviceId", a.customer_id AS "customerId",
  a.starts_at AS "startsAt", a.ends_at AS "endsAt", a.status, a.note, a.created_at AS "createdAt",
  json_build_object('id', s.id, 'name', s.name, 'durationMinutes', s.duration_minutes, 'price', s.price) AS service`;

interface ServiceWithBusiness {
  serviceId: number;
  businessId: number;
  durationMinutes: number;
  isActive: boolean;
  timezone: string;
}

async function loadService(serviceId: number): Promise<ServiceWithBusiness> {
  const { rows } = await pool.query<ServiceWithBusiness>(
    `SELECT s.id AS "serviceId", s.business_id AS "businessId", s.duration_minutes AS "durationMinutes",
            s.is_active AS "isActive", b.timezone
     FROM services s JOIN businesses b ON b.id = s.business_id
     WHERE s.id = $1`,
    [serviceId]
  );
  if (!rows[0] || !rows[0].isActive) throw notFound('Service');
  return rows[0];
}

export async function getAvailability(businessId: number, serviceId: number, date: string) {
  const service = await loadService(serviceId);
  if (service.businessId !== businessId) throw notFound('Service');

  const day = DateTime.fromISO(date, { zone: service.timezone });
  if (!day.isValid) throw badRequest('Invalid date');

  const { hours, specialDay } = await loadOpeningHours(pool, businessId, day);
  const { rows: busy } = await pool.query<{ start: Date; end: Date }>(
    `SELECT starts_at AS start, ends_at AS "end" FROM appointments
     WHERE business_id = $1 AND status IN ('pending', 'confirmed')
       AND starts_at < $3 AND ends_at > $2`,
    [businessId, day.startOf('day').toJSDate(), day.endOf('day').toJSDate()]
  );

  return {
    date,
    timezone: service.timezone,
    durationMinutes: service.durationMinutes,
    specialDay, // null on a normal day; lets clients show e.g. "closed for the holiday"
    slots: availableSlots({ date, timezone: service.timezone, hours, durationMinutes: service.durationMinutes, busy }),
  };
}

/** A new appointment time, booked or moved to, must be in the future and inside the booking window. */
function assertBookableTime(start: DateTime) {
  const now = DateTime.now();
  if (start <= now) throw badRequest('Appointment time must be in the future');
  if (start > now.plus({ days: MAX_DAYS_AHEAD })) {
    throw badRequest(`Appointments can be booked at most ${MAX_DAYS_AHEAD} days ahead`);
  }
}

/**
 * For the transaction that puts an appointment at `start`: checks that it is a valid slot in
 * that day's opening hours (special days included). It locks the business first, so changes to
 * its calendar take turns and the hours can't change until the transaction ends
 * (see business.locks.ts).
 */
async function assertSlotIsOpen(db: Queryable, businessId: number, start: DateTime, durationMinutes: number) {
  await lockBusiness(db, businessId);

  const { hours } = await loadOpeningHours(db, businessId, start);
  if (!isWithinWorkingHours(start, durationMinutes, hours)) {
    throw badRequest('Selected time is outside working hours or not a valid slot', { code: 'INVALID_SLOT' });
  }
}

export async function createAppointment(customerId: number, input: z.infer<typeof createAppointmentSchema>) {
  const service = await loadService(input.serviceId);
  const start = DateTime.fromISO(input.startsAt).setZone(service.timezone);
  assertBookableTime(start);

  const end = start.plus({ minutes: service.durationMinutes });

  const id = await withTransaction(async (client) => {
    await assertSlotIsOpen(client, service.businessId, start, service.durationMinutes);

    // Overlaps are rejected by the appointments_no_overlap constraint (mapped to 409 SLOT_TAKEN)
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO appointments (business_id, service_id, customer_id, starts_at, ends_at, note)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [service.businessId, service.serviceId, customerId, start.toJSDate(), end.toJSDate(), input.note ?? null]
    );
    return rows[0].id;
  });

  return getAppointment(id);
}

async function getAppointment(id: number) {
  const { rows } = await pool.query(
    `SELECT ${APPOINTMENT_COLUMNS},
            json_build_object('id', b.id, 'name', b.name, 'address', b.address) AS business
     FROM appointments a
     JOIN services s ON s.id = a.service_id
     JOIN businesses b ON b.id = a.business_id
     WHERE a.id = $1`,
    [id]
  );
  if (!rows[0]) throw notFound('Appointment');
  return rows[0];
}

export async function listMyAppointments(customerId: number, query: z.infer<typeof myAppointmentsQuery>) {
  const conditions = ['a.customer_id = $1'];
  const values: unknown[] = [customerId];

  if (query.status) {
    values.push(query.status);
    conditions.push(`a.status = $${values.length}`);
  }
  if (query.upcoming !== undefined) {
    conditions.push(query.upcoming ? 'a.starts_at >= now()' : 'a.starts_at < now()');
  }

  values.push(query.limit, toOffset(query));
  const { rows } = await pool.query(
    `SELECT ${APPOINTMENT_COLUMNS},
            json_build_object('id', b.id, 'name', b.name, 'address', b.address) AS business
     FROM appointments a
     JOIN services s ON s.id = a.service_id
     JOIN businesses b ON b.id = a.business_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY a.starts_at ${query.upcoming ? 'ASC' : 'DESC'}
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return rows;
}

export async function listBusinessAppointments(
  businessId: number,
  ownerId: number,
  query: z.infer<typeof businessAppointmentsQuery>
) {
  const business = await getOwnedBusiness(pool, businessId, ownerId);
  const conditions = ['a.business_id = $1'];
  const values: unknown[] = [businessId];

  if (query.date) {
    const day = DateTime.fromISO(query.date, { zone: business.timezone });
    values.push(day.startOf('day').toJSDate(), day.endOf('day').toJSDate());
    conditions.push(`a.starts_at BETWEEN $${values.length - 1} AND $${values.length}`);
  }
  if (query.status) {
    values.push(query.status);
    conditions.push(`a.status = $${values.length}`);
  }

  values.push(query.limit, toOffset(query));
  const { rows } = await pool.query(
    `SELECT ${APPOINTMENT_COLUMNS},
            json_build_object('id', u.id, 'fullName', u.full_name, 'phone', u.phone) AS customer
     FROM appointments a
     JOIN services s ON s.id = a.service_id
     JOIN users u ON u.id = a.customer_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY a.starts_at
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return rows;
}

interface LockedAppointment {
  businessId: number;
  status: AppointmentStatus;
  customerId: number;
  ownerId: number;
  startsAt: Date;
  durationMinutes: number;
  timezone: string;
  cancellationHours: number;
}

/**
 * Loads an appointment with a row lock, so two changes to the same appointment can't interleave,
 * and works out whether the user is its customer or the owner of the business. Anyone else gets
 * 404, so they can't even tell that the appointment exists.
 */
async function lockAppointment(db: Queryable, appointmentId: number, userId: number) {
  const { rows } = await db.query<LockedAppointment>(
    `SELECT a.business_id AS "businessId", a.status, a.customer_id AS "customerId", b.owner_id AS "ownerId",
            a.starts_at AS "startsAt", (extract(epoch FROM a.ends_at - a.starts_at) / 60)::int AS "durationMinutes",
            b.timezone, b.cancellation_hours AS "cancellationHours"
     FROM appointments a JOIN businesses b ON b.id = a.business_id
     WHERE a.id = $1
     FOR UPDATE OF a`,
    [appointmentId]
  );
  const appointment = rows[0];
  const actor: Actor | null =
    appointment?.ownerId === userId ? 'owner' : appointment?.customerId === userId ? 'customer' : null;
  if (!appointment || !actor) throw notFound('Appointment');

  return { appointment, actor };
}

/** Customers can cancel or move an appointment only until the business's deadline. */
function assertBeforeDeadline(appointment: LockedAppointment, action: 'cancelled' | 'rescheduled') {
  const hoursLeft = DateTime.fromJSDate(appointment.startsAt).diffNow('hours').hours;
  if (hoursLeft < appointment.cancellationHours) {
    throw forbidden(`Appointments can be ${action} up to ${appointment.cancellationHours} hours before`);
  }
}

export async function updateStatus(appointmentId: number, userId: number, to: AppointmentStatus) {
  await withTransaction(async (client) => {
    const { appointment, actor } = await lockAppointment(client, appointmentId, userId);

    if (!canTransition(actor, appointment.status, to)) {
      throw conflict(`Cannot change status from ${appointment.status} to ${to}`, 'INVALID_TRANSITION');
    }
    if (actor === 'customer') assertBeforeDeadline(appointment, 'cancelled');
    if (to === 'completed' && DateTime.fromJSDate(appointment.startsAt) > DateTime.now()) {
      throw conflict('An appointment cannot be completed before it starts', 'INVALID_TRANSITION');
    }

    await client.query('UPDATE appointments SET status = $2, updated_at = now() WHERE id = $1', [
      appointmentId,
      to,
    ]);
  });

  return getAppointment(appointmentId);
}

/**
 * Moves an active appointment to a new start time; its length stays the same.
 *
 * This is one UPDATE in a transaction, not "cancel and book again": if the new time is taken,
 * the appointments_no_overlap constraint rejects the UPDATE (409 SLOT_TAKEN), the transaction
 * rolls back and the appointment keeps its old time. The constraint only compares the new time
 * with the other active appointments, so moving 10:00 to 10:15 works although the times overlap.
 */
export async function rescheduleAppointment(appointmentId: number, userId: number, startsAt: string) {
  await withTransaction(async (client) => {
    const { appointment, actor } = await lockAppointment(client, appointmentId, userId);

    if (!ACTIVE_STATUSES.includes(appointment.status)) {
      throw conflict(`A ${appointment.status} appointment cannot be rescheduled`, 'NOT_ACTIVE');
    }
    if (actor === 'customer') assertBeforeDeadline(appointment, 'rescheduled');

    const start = DateTime.fromISO(startsAt).setZone(appointment.timezone);
    if (start.toMillis() === appointment.startsAt.getTime()) return; // already at that time

    assertBookableTime(start);
    await assertSlotIsOpen(client, appointment.businessId, start, appointment.durationMinutes);

    // The owner has to confirm a time the customer picked; the owner's own changes stay as they are
    const status = actor === 'customer' ? 'pending' : appointment.status;
    const end = start.plus({ minutes: appointment.durationMinutes });
    await client.query(
      'UPDATE appointments SET starts_at = $2, ends_at = $3, status = $4, updated_at = now() WHERE id = $1',
      [appointmentId, start.toJSDate(), end.toJSDate(), status]
    );
  });

  return getAppointment(appointmentId);
}
