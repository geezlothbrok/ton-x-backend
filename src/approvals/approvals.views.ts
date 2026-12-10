import { z } from 'zod';
import { FILE_KINDS, PAPERS } from '../registration/papers.js';

export const applicantList = z.object({
  total: z.number().int(),
  rows: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      truck: z.string(),
      city: z.string(),
      sentAt: z.iso.datetime(),
      papersIn: z.number().int(),
      papersTotal: z.number().int(),
    }),
  ),
});

export const applicant = z.object({
  id: z.uuid(),
  name: z.string(),
  phone: z.string(),
  city: z.string(),
  sentAt: z.iso.datetime(),
  truck: z.object({ type: z.string(), art: z.string().optional(), plate: z.string() }),
  papers: z.array(
    z.object({
      id: z.enum(PAPERS),
      title: z.string(),
      photoLabel: z.string(),
      /** The first photo's link; `photos` has them all. Links work for 5 minutes. */
      photoUrl: z.url().optional(),
      photos: z.array(z.object({ part: z.enum(FILE_KINDS), label: z.string(), url: z.url() })),
      sent: z.boolean(),
      hint: z.string().optional(),
      typed: z.array(z.object({ label: z.string(), value: z.string() })),
      /** Licence, roadworthy and insurance only. */
      endsOn: z.iso.date().nullable().optional(),
      verdict: z.enum(['unchecked', 'ok', 'redo']),
    }),
  ),
  status: z.enum(['waiting', 'approved', 'sent_back']),
});

export const papersEnding = z.object({
  total: z.number().int(),
  rows: z.array(
    z.object({
      driverId: z.uuid(),
      plate: z.string(),
      driver: z.string(),
      paper: z.string(),
      endsOn: z.iso.date(),
      daysLeft: z.number().int(),
    }),
  ),
});
