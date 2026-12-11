import { z } from 'zod';
import { DRIVER_STATUSES } from './admin-drivers.rules.js';

const status = z.enum(DRIVER_STATUSES);

/** ADrivers: one row per approved driver. */
export const driverRow = z.object({
  id: z.uuid(),
  name: z.string(),
  /** The truck type's name. */
  truck: z.string(),
  plate: z.string(),
  /** Average stars from customers, to one decimal; 0 until someone rates the driver. */
  score: z.number(),
  /** Completed trips (the cash was confirmed). */
  trips: z.number().int(),
  status,
});
export const driverList = z.object({ rows: z.array(driverRow), total: z.number().int() });

export const driverBlock = z.object({
  length: z.enum(['7d', '30d', 'review']),
  /** When the block ends by itself; null for "until reviewed". */
  until: z.iso.datetime().nullable(),
  reason: z.string(),
  by: z.string(),
  at: z.iso.datetime(),
});

/** ADriver. */
export const driverDetail = z.object({
  id: z.uuid(),
  name: z.string(),
  /** For staff with drivers.view, as on ACustomer. */
  phone: z.string(),
  status,
  /** The trip the driver is on now, also while blocked (it finishes, D-030). */
  tripId: z.string().optional(),
  /** Average stars to one decimal; 0 until someone rates the driver. */
  score: z.number(),
  trips: z.number().int(),
  /** Completed out of completed and cancelled by the driver, as DEarnings; 0 before any. */
  completedPct: z.number().int(),
  completedTargetPct: z.number().int(),
  /** Cedis kept in the last 7 days after our fee, with waiting fees (DEarnings). */
  earnedLast7Days: z.number(),
  complaints: z.object({ open: z.number().int(), latest: z.string().optional() }),
  truck: z.object({
    type: z.string(),
    art: z.string().optional(),
    plate: z.string(),
    canCarry: z.string(),
  }),
  papers: z.array(
    z.object({
      id: z.enum(['ghana-card', 'licence', 'roadworthy', 'insurance']),
      title: z.string(),
      endsOn: z.iso.date().nullable(),
      state: z.enum(['valid', 'ends_soon', 'ended', 'checking']),
    }),
  ),
  block: driverBlock.optional(),
  /** The truck is flagged for checking after a complaint (D-036). */
  truckFlag: z
    .object({
      plate: z.string(),
      reason: z.string(),
      by: z.string(),
      at: z.iso.datetime(),
      complaintRef: z.string().optional(),
    })
    .optional(),
});
