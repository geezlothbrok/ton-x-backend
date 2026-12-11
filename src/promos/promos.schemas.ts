import { z } from 'zod';

/** Most a code may give (APromoNew). */
export const MAX_CEDIS_OFF = 200;
export const MAX_PERCENT_OFF = 50;
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const promoBody = z
  .object({
    code: z
      .string()
      .trim()
      .transform((c) => c.toUpperCase())
      .pipe(z.string().regex(/^[A-Z0-9]{4,12}$/)),
    kind: z.enum(['cedis', 'percent']),
    amount: z.number().int().min(1),
    maxUses: z.number().int().min(1).max(100_000),
    worksOn: z.enum(['all', 'light', 'cargo', 'towing', 'container']),
    lastDay: ymd,
    /** The fare before the discount must be at least this (D-062). */
    minFareCedis: z.number().int().min(1).max(100_000).nullish(),
    /** Most cedis the code may give in total (D-062). */
    budgetCedis: z.number().int().min(1).max(10_000_000).nullish(),
  })
  .refine((b) => b.amount <= (b.kind === 'cedis' ? MAX_CEDIS_OFF : MAX_PERCENT_OFF), {
    path: ['amount'],
    message: 'Too much off',
  });
export type PromoBody = z.infer<typeof promoBody>;

export const stopBody = z.object({ reason: z.string().trim().max(300) });

/** One code with how much it has been used (APromos, APromo). */
export const promoView = z.object({
  code: z.string(),
  kind: z.enum(['cedis', 'percent']),
  amount: z.number().int(),
  worksOn: z.enum(['all', 'light', 'cargo', 'towing', 'container']),
  firstTripOnly: z.boolean(),
  used: z.number().int(),
  maxUses: z.number().int(),
  lastDay: ymd,
  status: z.enum(['live', 'ended', 'stopped']),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
  stopped: z.object({ by: z.string(), at: z.iso.datetime(), reason: z.string() }).optional(),
  /** Discount given so far, in GH₵. */
  givenSoFar: z.number(),
  minFareCedis: z.number().int().nullable(),
  budgetCedis: z.number().int().nullable(),
  /** Only for a campaign's people or for birthday greetings (D-062). */
  keptFor: z.enum(['campaign', 'birthdays']).nullable(),
});

/** Checking a code from the customer app (CPromo). */
export const checkBody = z.object({
  code: z.string().trim().min(1).max(20),
  /** With the quote and truck, the discount is worked out for this booking. */
  quoteId: z.string().max(40).optional(),
  truckTypeId: z.uuid().optional(),
});
export type CheckBody = z.infer<typeof checkBody>;

export const customerPromo = z.object({
  code: z.string(),
  /** GH₵ off this booking (for a percent code, 0 until the truck and quote are known). */
  discount: z.number(),
  /** "GH₵ 20 off your first trip. Ends 31 Dec." */
  description: z.string(),
});
