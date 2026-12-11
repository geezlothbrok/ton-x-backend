import { z } from 'zod';

/** ASettings: where TON X works and how a driver is found. */
export const settingsView = z.object({
  regions: z.array(z.object({ id: z.string(), name: z.string(), on: z.boolean() })),
  firstSearchKm: z.number().int(),
  acceptSeconds: z.number().int(),
  widestSearchKm: z.number().int(),
  /** 0 Sunday … 6 Saturday. */
  feesDueDay: z.number().int(),
  /** Most off one trip for one customer, all discounts together, whole cedis (D-033). */
  maxDiscount: z.number().int(),
  /** E.164, or null: the apps use their built-in number. */
  supportPhone: z.string().nullable(),
  /** ADriver "Target is …%": the completed share every driver should reach (D-064). */
  completedTargetPct: z.number().int(),
  /** AOverview "Target is … min": the average pickup wait aimed for (D-064). */
  pickupTargetMin: z.number().int(),
  /** Trip money changes over this many cedis wait for a second admin (D-032). */
  secondAdminOver: z.number().int(),
  updatedAt: z.iso.datetime(),
  /** Missing until someone saves the settings. */
  updatedBy: z.string().optional(),
});

export const settingsBody = z.object({
  regions: z
    .array(
      z.object({
        id: z.string().max(40),
        /** Ignored: the server keeps the names. */
        name: z.string().max(60).optional(),
        on: z.boolean(),
      }),
    )
    .max(40),
  firstSearchKm: z.number(),
  acceptSeconds: z.number(),
  widestSearchKm: z.number(),
  feesDueDay: z.number(),
  maxDiscount: z.number(),
  supportPhone: z.string().max(20).nullable(),
  completedTargetPct: z.number(),
  pickupTargetMin: z.number(),
  secondAdminOver: z.number(),
  /** The `updatedAt` the page started from. */
  basedOn: z.iso.datetime(),
});
export type SettingsBody = z.infer<typeof settingsBody>;

/** The apps' public config (no sign-in): only values safe for anyone to read. */
export const appConfigView = z.object({
  /** TON X support line (E.164), or null: the app uses its built-in number. */
  supportPhone: z.string().nullable(),
});
