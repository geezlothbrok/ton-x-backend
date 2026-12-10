import { z } from 'zod';

/** The papers a driver renews in the app (D-047): the ones with an end date. */
export const RENEWED_PAPERS = ['licence', 'roadworthy', 'insurance'] as const;
export type RenewedPaper = (typeof RENEWED_PAPERS)[number];

export const renewalSent = z.object({
  paper: z.enum(RENEWED_PAPERS),
  state: z.literal('checking'),
  endsOn: z.iso.date(),
});

const renewalRow = z.object({
  id: z.uuid(),
  driverId: z.uuid(),
  driver: z.string(),
  /** "Kia Bongo · GT 4821-24" */
  truck: z.string(),
  paper: z.enum(RENEWED_PAPERS),
  title: z.string(),
  /** The paper in use now: when it ends. */
  currentEndsOn: z.iso.date(),
  /** The end date the driver typed for the new one. */
  newEndsOn: z.iso.date(),
  sentAt: z.iso.datetime(),
});

export const renewalList = z.object({ total: z.number().int(), rows: z.array(renewalRow) });

const photo = z.object({
  /** Works for 5 minutes. Only while the renewal waits. */
  photoUrl: z.url().optional(),
  photoLabel: z.string(),
});

export const renewal = renewalRow.extend({
  current: photo,
  next: photo,
  decided: z
    .object({
      verdict: z.enum(['ok', 'redo']),
      by: z.string(),
      at: z.iso.datetime(),
      message: z.string().optional(),
    })
    .optional(),
});
