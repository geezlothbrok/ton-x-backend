import { z } from 'zod';
import { FILE_KINDS, PAPERS } from './papers.js';

export const uploadResult = z.object({
  document: z.enum(FILE_KINDS),
  state: z.literal('sent'),
  sizeBytes: z.number().int(),
  sha256: z.string(),
});

const fix = z.object({
  paper: z.enum(PAPERS),
  /** The first photo to take again; `documents` lists them all. */
  document: z.enum(FILE_KINDS),
  documents: z.array(z.enum(FILE_KINDS)),
  title: z.string(),
  /** The admin's message, in their words. */
  reason: z.string(),
  short: z.string(),
});

export const registrationStatus = z.object({
  approval: z.enum(['registering', 'pending', 'needs_fix', 'approved']),
  firstName: z.string().optional(),
  checks: z.array(z.object({ label: z.string(), state: z.enum(['done', 'checking', 'fix']) })),
  fix: fix.optional(),
  fixes: z.array(fix),
  documents: z.array(z.enum(FILE_KINDS)),
});

export const driverPapers = z.array(
  z.object({
    id: z.enum(['ghana-card', 'licence', 'roadworthy', 'insurance', 'registration']),
    title: z.string(),
    endsOn: z.iso.date().nullable(),
    /** The paper in use. `checking` only before approval. */
    status: z.enum(['valid', 'renew', 'expired', 'checking']),
    /** A new photo sent after approval (D-047): being checked, or a new one asked for. */
    renewal: z
      .object({
        state: z.enum(['checking', 'fix']),
        /** The end date typed with the new photo. */
        endsOn: z.iso.date(),
        sentAt: z.iso.datetime(),
        /** `fix` only: the admin's message. */
        message: z.string().optional(),
      })
      .optional(),
  }),
);

export const driverTrucks = z.array(
  z.object({
    id: z.uuid(),
    name: z.string(),
    image: z.string().nullable(),
    plate: z.string(),
    status: z.enum(['in_use', 'checking', 'ready']),
  }),
);
