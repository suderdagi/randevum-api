import { DateTime, Interval } from 'luxon';

export interface WorkingDay {
  opensAt: string; // "09:00" or "09:00:00"
  closesAt: string; // "18:30" or "18:30:00"
}

/** Hours of a special day; both are null when the business is closed all day. */
export interface SpecialHours {
  opensAt: string | null;
  closesAt: string | null;
}

export interface TimeRange {
  start: Date;
  end: Date;
}

export interface AppointmentTime extends TimeRange {
  id: number;
}

export const SLOT_STEP_MINUTES = 15;

/** Customers can book at most this many days ahead. */
export const MAX_DAYS_AHEAD = 60;

/**
 * The hours that apply on a specific date. A special day replaces the weekly working hours of
 * that date, so it can close a normal working day or open a day that is normally closed.
 */
export function openingHours(weekly: WorkingDay | null, special: SpecialHours | null): WorkingDay | null {
  if (!special) return weekly;
  if (special.opensAt === null || special.closesAt === null) return null; // closed all day
  return { opensAt: special.opensAt, closesAt: special.closesAt };
}

/** Working hours of a calendar day in the business's timezone, as a UTC interval. */
export function workingInterval(date: string, timezone: string, hours: WorkingDay): Interval {
  const day = DateTime.fromISO(date, { zone: timezone });
  const at = (time: string) => {
    const [hour, minute] = time.split(':').map(Number);
    return day.set({ hour, minute, second: 0, millisecond: 0 });
  };
  return Interval.fromDateTimes(at(hours.opensAt), at(hours.closesAt));
}

/**
 * Free start times for a service on a given day.
 *
 * Candidate starts are generated every 15 minutes inside working hours. A candidate is kept if
 * the whole appointment fits before closing time, it doesn't overlap an existing booking, it
 * is not in the past and it is not further ahead than customers are allowed to book. All
 * comparisons happen on absolute instants, so daylight saving time and the server's own
 * timezone don't matter.
 */
export function availableSlots(params: {
  date: string;
  timezone: string;
  hours: WorkingDay | null;
  durationMinutes: number;
  busy: TimeRange[];
  now?: Date;
}): string[] {
  const { date, timezone, hours, durationMinutes, busy } = params;
  if (!hours) return []; // closed that day

  const open = workingInterval(date, timezone, hours);
  const now = DateTime.fromJSDate(params.now ?? new Date());
  const latest = now.plus({ days: MAX_DAYS_AHEAD }); // the same limit createAppointment uses
  const booked = busy.map((b) => Interval.fromDateTimes(b.start, b.end));
  const slots: string[] = [];

  for (let start = open.start!; ; start = start.plus({ minutes: SLOT_STEP_MINUTES })) {
    const end = start.plus({ minutes: durationMinutes });
    if (end > open.end! || start > latest) break;
    if (start <= now) continue;

    const candidate = Interval.fromDateTimes(start, end);
    if (booked.some((b) => b.overlaps(candidate))) continue;

    slots.push(start.toISO()!);
  }

  return slots;
}

/**
 * Ids of the appointments that would no longer fit inside the opening hours of their day, e.g.
 * after an owner shortens the hours or closes the day. `hoursOn` gives the hours of a calendar
 * day in the business's timezone, or null when the business is closed that day.
 */
export function appointmentsOutsideHours(
  appointments: AppointmentTime[],
  timezone: string,
  hoursOn: (day: DateTime) => WorkingDay | null
): number[] {
  return appointments
    .filter((appointment) => {
      const day = DateTime.fromJSDate(appointment.start, { zone: timezone });
      const hours = hoursOn(day);
      if (!hours) return true; // closed that day

      const open = workingInterval(day.toISODate()!, timezone, hours);
      return !open.engulfs(Interval.fromDateTimes(appointment.start, appointment.end));
    })
    .map((appointment) => appointment.id);
}

/** Checks that a requested start time is a valid slot start for that day. */
export function isWithinWorkingHours(
  start: DateTime,
  durationMinutes: number,
  hours: WorkingDay | null
): boolean {
  if (!hours) return false;
  const open = workingInterval(start.toISODate()!, start.zoneName!, hours);
  const end = start.plus({ minutes: durationMinutes });
  const minutesFromOpen = start.diff(open.start!, 'minutes').minutes;

  return start >= open.start! && end <= open.end! && minutesFromOpen % SLOT_STEP_MINUTES === 0;
}
