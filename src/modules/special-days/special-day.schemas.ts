import { z } from 'zod';
import { idParam, isoDate, timeOfDay } from '../../lib/validation.js';

const note = z.string().trim().max(200).optional();

// Either closed all day, or open with hours that replace the weekly ones for that date
export const specialDaySchema = z.discriminatedUnion('closed', [
  z.object({ closed: z.literal(true), note }),
  z
    .object({ closed: z.literal(false), opensAt: timeOfDay, closesAt: timeOfDay, note })
    .refine((day) => day.opensAt < day.closesAt, { message: 'opensAt must be before closesAt', path: ['closesAt'] }),
]);

export const specialDayParams = idParam.extend({ date: isoDate });

export const specialDaysQuery = z
  .object({
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from must not be after to', path: ['to'] });
