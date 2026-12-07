import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import {
  appointmentsOutsideHours,
  availableSlots,
  isWithinWorkingHours,
  openingHours,
} from '../src/modules/appointments/availability.js';

const tz = 'Europe/Istanbul';
const hours = { opensAt: '09:00:00', closesAt: '11:00:00' };
const dayBefore = new Date('2026-11-30T12:00:00Z');

const at = (time: string) => DateTime.fromISO(`2026-12-01T${time}`, { zone: tz });

describe('availableSlots', () => {
  it('returns every 15 minutes where the whole service fits', () => {
    const slots = availableSlots({ date: '2026-12-01', timezone: tz, hours, durationMinutes: 30, busy: [], now: dayBefore });

    expect(slots[0]).toBe('2026-12-01T09:00:00.000+03:00');
    expect(slots.at(-1)).toBe('2026-12-01T10:30:00.000+03:00'); // 10:30 + 30 min = closing time
    expect(slots).toHaveLength(7);
  });

  it('removes slots that overlap an existing booking', () => {
    const busy = [{ start: at('09:30').toJSDate(), end: at('10:00').toJSDate() }];
    const slots = availableSlots({ date: '2026-12-01', timezone: tz, hours, durationMinutes: 30, busy, now: dayBefore });

    expect(slots).not.toContain('2026-12-01T09:15:00.000+03:00'); // would run until 09:45
    expect(slots).not.toContain('2026-12-01T09:30:00.000+03:00');
    expect(slots).not.toContain('2026-12-01T09:45:00.000+03:00');
    expect(slots).toContain('2026-12-01T09:00:00.000+03:00'); // ends exactly when the booking starts
    expect(slots).toContain('2026-12-01T10:00:00.000+03:00'); // starts exactly when it ends
  });

  it('skips times that already passed', () => {
    const now = at('10:05').toJSDate();
    const slots = availableSlots({ date: '2026-12-01', timezone: tz, hours, durationMinutes: 30, busy: [], now });
    expect(slots).toEqual(['2026-12-01T10:15:00.000+03:00', '2026-12-01T10:30:00.000+03:00']);
  });

  it('stops at the end of the booking window', () => {
    // Bookings are allowed at most 60 days ahead, so 2026-07-31 10:05 is the latest possible start
    const now = new Date('2026-06-01T07:05:00Z'); // 10:05 in Istanbul
    const lastDay = availableSlots({ date: '2026-07-31', timezone: tz, hours, durationMinutes: 30, busy: [], now });
    const tooFar = availableSlots({ date: '2026-08-01', timezone: tz, hours, durationMinutes: 30, busy: [], now });

    expect(lastDay.at(-1)).toBe('2026-07-31T10:00:00.000+03:00');
    expect(tooFar).toEqual([]);
  });

  it('returns nothing on a closed day', () => {
    expect(availableSlots({ date: '2026-12-01', timezone: tz, hours: null, durationMinutes: 30, busy: [] })).toEqual([]);
  });

  it('handles daylight saving time changes correctly', () => {
    // Berlin switches to summer time on 2026-03-29; local working hours must stay 09:00-11:00
    const slots = availableSlots({
      date: '2026-03-29',
      timezone: 'Europe/Berlin',
      hours,
      durationMinutes: 60,
      busy: [],
      now: new Date('2026-03-01T00:00:00Z'),
    });
    expect(slots[0]).toBe('2026-03-29T09:00:00.000+02:00');
  });
});

describe('isWithinWorkingHours', () => {
  it('accepts a slot aligned to 15 minutes inside working hours', () => {
    expect(isWithinWorkingHours(at('10:15'), 30, hours)).toBe(true);
  });

  it('rejects slots that end after closing, start before opening or are not aligned', () => {
    expect(isWithinWorkingHours(at('10:45'), 30, hours)).toBe(false);
    expect(isWithinWorkingHours(at('08:45'), 30, hours)).toBe(false);
    expect(isWithinWorkingHours(at('09:10'), 30, hours)).toBe(false);
  });
});

describe('openingHours', () => {
  const weekly = { opensAt: '09:00:00', closesAt: '18:00:00' };

  it('uses the weekly hours when there is no special day', () => {
    expect(openingHours(weekly, null)).toEqual(weekly);
  });

  it('is closed on a closed special day', () => {
    expect(openingHours(weekly, { opensAt: null, closesAt: null })).toBeNull();
  });

  it('uses the special hours, even on a day that is normally closed', () => {
    const special = { opensAt: '10:00', closesAt: '14:00' };
    expect(openingHours(weekly, special)).toEqual(special);
    expect(openingHours(null, special)).toEqual(special);
  });
});

describe('appointmentsOutsideHours', () => {
  // 2026-12-01 is a Tuesday (weekday 2), 2026-12-02 a Wednesday (weekday 3)
  const appointment = (id: number, date: string, start: string, end: string) => ({
    id,
    start: DateTime.fromISO(`${date}T${start}`, { zone: tz }).toJSDate(),
    end: DateTime.fromISO(`${date}T${end}`, { zone: tz }).toJSDate(),
  });
  const appointments = [
    appointment(1, '2026-12-01', '09:00', '09:30'),
    appointment(2, '2026-12-01', '10:30', '11:00'), // ends exactly at closing time
    appointment(3, '2026-12-02', '10:45', '11:15'), // runs past closing time
  ];

  it('returns nothing when every appointment still fits', () => {
    expect(appointmentsOutsideHours(appointments.slice(0, 2), tz, () => hours)).toEqual([]);
  });

  it('returns appointments that start or end outside the hours', () => {
    expect(appointmentsOutsideHours(appointments, tz, () => hours)).toEqual([3]);
    expect(appointmentsOutsideHours(appointments, tz, () => ({ opensAt: '09:15', closesAt: '11:00' }))).toEqual([1, 3]);
  });

  it('returns every appointment on a closed day', () => {
    const closedOnTuesdays = (day: DateTime) => (day.weekday === 2 ? null : { opensAt: '09:00', closesAt: '12:00' });
    expect(appointmentsOutsideHours(appointments, tz, closedOnTuesdays)).toEqual([1, 2]);
  });

  it('looks at the day in the business timezone', () => {
    // 23:30 in Istanbul is still 2026-12-01 there, but already 2026-12-02 in Tokyo
    const late = [appointment(4, '2026-12-01', '23:30', '23:45')];
    const openOnTuesdayNights = (day: DateTime) => (day.weekday === 2 ? { opensAt: '20:00', closesAt: '23:59' } : null);
    expect(appointmentsOutsideHours(late, tz, openOnTuesdayNights)).toEqual([]);
    expect(appointmentsOutsideHours(late, 'Asia/Tokyo', openOnTuesdayNights)).toEqual([4]);
  });
});
