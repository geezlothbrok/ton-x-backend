import { z } from 'zod';

const customerType = z.enum(['person', 'business']);

export const customerRow = z.object({
  id: z.uuid(),
  name: z.string(),
  type: customerType,
  phone: z.string(),
  trips: z.number().int(),
  spent: z.number(),
  lastTripAt: z.iso.datetime().optional(),
  blocked: z.boolean(),
});
export const customerList = z.object({ rows: z.array(customerRow), total: z.number().int() });

/** Trips, money and rating are zero and empty here for now; discounts are real (D-033). */
export const customerDetail = z.object({
  id: z.uuid(),
  name: z.string(),
  type: customerType,
  phone: z.string(),
  trips: z.object({
    rows: z.array(
      z.object({
        id: z.string(),
        route: z.string(),
        truck: z.string(),
        createdAt: z.iso.datetime(),
        fare: z.number(),
        cancelled: z.boolean(),
      }),
    ),
    total: z.number().int(),
    cancelled: z.number().int(),
  }),
  spent: z.number(),
  firstTripAt: z.iso.datetime().optional(),
  /** Open discounts: money off the next trip (D-033). */
  discounts: z.array(z.object({ id: z.string(), amount: z.number(), label: z.string() })),
  rating: z.object({ score: z.number(), count: z.number().int() }),
  /** Most off one trip, all discounts together (cedis). */
  maxDiscount: z.number(),
  block: z
    .object({
      length: z.enum(['7d', '30d', 'review']),
      until: z.iso.datetime().nullable(),
      reason: z.string(),
      by: z.string(),
      at: z.iso.datetime(),
    })
    .optional(),
});
