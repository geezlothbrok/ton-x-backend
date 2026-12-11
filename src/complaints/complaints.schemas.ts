import { z } from 'zod';
import { COMPLAINT_STATUSES, HIDE_REASONS, PARTY_ROLES } from './complaints.rules.js';

/**
 * Complaints and safety (D-018, D-060). The shapes match the apps' types:
 * admin `features/complaints/types.ts`, customer `features/support/types.ts`.
 */

const iso = z.iso.datetime();
const partyRole = z.enum(PARTY_ROLES);
const status = z.enum(COMPLAINT_STATUSES);

// ——— Admin: answers ———

export const party = z.object({ id: z.string(), name: z.string(), role: partyRole });

export const complaintRow = z.object({
  id: z.string(),
  /** The short number people quote on the phone: "1187". */
  reference: z.string(),
  from: party,
  about: party.optional(),
  categoryId: z.string(),
  categoryLabel: z.string(),
  title: z.string(),
  tripId: z.string().optional(),
  status,
  urgent: z.boolean(),
  createdAt: iso,
  updatedAt: iso,
  assignee: z.object({ id: z.string(), name: z.string() }).optional(),
});

export const complaintStep = z.object({
  to: status,
  label: z.string(),
  note: z.enum(['none', 'to_person', 'team']),
});

const messageTo = z.enum(['person', 'about', 'both']);

export const complaintDetail = complaintRow.extend({
  description: z.string(),
  events: z.array(
    z.object({
      status,
      at: iso,
      /** Staff name; missing for the app or an automatic step. */
      by: z.string().optional(),
      note: z.string().optional(),
      toPerson: z.boolean().optional(),
    }),
  ),
  messages: z.array(
    z.object({
      id: z.string(),
      from: z.enum(['person', 'about', 'staff']),
      name: z.string(),
      to: messageTo.optional(),
      text: z.string(),
      at: iso,
      photoCount: z.number().int().optional(),
    }),
  ),
  notes: z.array(z.object({ id: z.string(), by: z.string(), at: iso, text: z.string() })),
  /** Counts only; the files come from "open evidence", which is recorded every time. */
  evidence: z.object({ photos: z.number().int(), documents: z.number().int() }),
  trip: z
    .object({
      id: z.string(),
      route: z.string(),
      date: iso,
      truck: z.string(),
      driver: z
        .object({ id: z.string(), name: z.string(), plate: z.string(), blocked: z.boolean() })
        .optional(),
      customer: z.object({ id: z.string(), name: z.string(), blocked: z.boolean() }),
    })
    .optional(),
  truckFlag: z
    .object({
      plate: z.string(),
      reason: z.string(),
      by: z.string(),
      at: iso,
      complaintRef: z.string().optional(),
    })
    .optional(),
  earlier: z.array(complaintRow),
  handlers: z.array(z.object({ id: z.string(), name: z.string() })),
  next: z.array(complaintStep),
  /** Legal hold (D-088): while set, the complaint and its evidence are not deleted. */
  hold: z.object({ by: z.string(), at: iso, reason: z.string() }).optional(),
  /** When the deletion job removes it: finished and not held only. */
  deletesOn: iso.optional(),
  /** The viewer is an owner, who alone places or lifts a hold. */
  canHold: z.boolean(),
});

export const complaintList = z.object({
  rows: z.array(complaintRow),
  total: z.number().int(),
  counts: z.object({
    open: z.number().int(),
    urgent: z.number().int(),
    waiting: z.number().int(),
    escalated: z.number().int(),
    unassigned: z.number().int(),
  }),
  aboutName: z.string().optional(),
});

export const evidenceOpen = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['photo', 'document']),
      label: z.string(),
      from: z.string(),
      at: iso,
      /** Opens the file for 5 minutes; missing while the photo is still on its way. */
      url: z.string().optional(),
    }),
  ),
  expiresAt: iso,
});

export const complaintCategory = z.object({
  id: z.string(),
  role: partyRole,
  label: z.string(),
  urgent: z.boolean(),
  hidden: z.boolean(),
  /** Complaints in the last 90 days. */
  recent: z.number().int(),
});

export const repeatIssues = z.object({
  people: z.array(
    party.extend({
      total: z.number().int(),
      open: z.number().int(),
      topCategory: z.string(),
      lastAt: iso,
      blocked: z.boolean(),
    }),
  ),
  categories: z.array(z.object({ label: z.string(), role: partyRole, count: z.number().int() })),
});

export const reviewRow = z.object({
  /** The rating's id (the same id the customer app reports). */
  id: z.string(),
  stars: z.number().int(),
  text: z.string(),
  by: party,
  about: party,
  tripId: z.string(),
  createdAt: iso,
  state: z.enum(['held', 'published', 'hidden']),
  heldFor: z.literal('personal_details').optional(),
  reports: z.array(z.object({ reason: z.string(), byRole: partyRole, at: iso })),
  openReports: z.number().int(),
});

export const reviewDetail = reviewRow.extend({
  history: z.array(
    z.object({
      action: z.enum(['held', 'reported', 'shown', 'kept', 'hidden']),
      at: iso,
      by: z.string().optional(),
      reason: z.string().optional(),
    }),
  ),
});

export const plateResult = z.object({ plate: z.string() });

// ——— Admin: requests ———

export const complaintQuery = z.object({
  status: z.enum(['open', 'new', 'waiting', 'escalated', 'finished', 'all']).default('open'),
  category: z.string().max(80).default('all'),
  from: z.enum(['all', 'customer', 'driver']).default('all'),
  /** Only complaints about this person. */
  about: z.string().max(40).default(''),
  q: z.string().max(80).default(''),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ComplaintQuery = z.infer<typeof complaintQuery>;

export const assignBody = z.object({ adminId: z.uuid() });
export const statusBody = z.object({
  to: status,
  note: z.string().max(2000).optional(),
  /** `updatedAt` the admin was looking at: a change by someone else since answers 409. */
  basedOn: z.iso.datetime({ offset: true }),
});
export type StatusBody = z.infer<typeof statusBody>;
export const staffMessageBody = z.object({ to: messageTo, text: z.string().max(2000) });
export const noteBody = z.object({ text: z.string().max(2000) });
export const levelBody = z.object({ urgent: z.boolean() });
export const flagBody = z.object({ reason: z.string().max(500) });
export const holdBody = z.object({ reason: z.string().max(500) });
export const categoryBody = z.object({
  role: partyRole,
  label: z.string().max(60),
  urgent: z.boolean().default(false),
});
export const categoryChange = z.object({
  urgent: z.boolean().optional(),
  hidden: z.boolean().optional(),
});
export const reviewsQuery = z.object({
  state: z.enum(['to_check', 'hidden', 'all']).default('to_check'),
});
export const reviewBody = z.object({
  decision: z.enum(['show', 'keep', 'hide']),
  reason: z.enum(Object.keys(HIDE_REASONS) as [keyof typeof HIDE_REASONS]).optional(),
  note: z.string().max(1000).optional(),
});
export type ReviewBody = z.infer<typeof reviewBody>;

// ——— Phone apps ———

/** Ids the phone makes for photos ("ph-…"). */
const phoneId = z.string().regex(/^[A-Za-z0-9_-]{6,64}$/);

/** What the app says about a photo before sending it: the file follows by its upload link. */
export const photoInfo = z.object({
  id: phoneId,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  takenAt: z.iso.datetime({ offset: true }),
  bytes: z
    .number()
    .int()
    .min(1)
    .max(10 * 1024 * 1024),
});
export type PhotoInfo = z.infer<typeof photoInfo>;

export const createComplaintBody = z.object({
  categoryId: z.string().max(80),
  description: z.string().trim().min(10).max(2000),
  /** A trip the person was on ("TX-20501"); the complaint is then about the other person. */
  tripId: z.string().max(20).optional(),
  /** Up to 4 photos, named first; each file is then sent to its upload link. */
  photos: z.array(photoInfo).max(4).default([]),
});
export type CreateComplaintBody = z.infer<typeof createComplaintBody>;

export const personMessageBody = z.object({
  text: z.string().trim().max(2000).default(''),
  photos: z.array(photoInfo).max(4).default([]),
});
export type PersonMessageBody = z.infer<typeof personMessageBody>;

export const photoLinkBody = z.object({ id: phoneId, sha256: z.string().regex(/^[0-9a-f]{64}$/) });

export const uploadLink = z.object({
  /** On this API: the app puts its own address in front of a path starting with "/". */
  url: z.string(),
  headers: z.record(z.string(), z.string()),
  expiresAt: iso,
});

export const phoneCategory = z.object({ id: z.string(), label: z.string() });

export const phoneComplaint = z.object({
  id: z.string(),
  reference: z.string(),
  categoryId: z.string(),
  categoryLabel: z.string(),
  title: z.string(),
  description: z.string(),
  tripId: z.string().optional(),
  /** "Abossey Okai to Tema, 8 Dec" */
  tripLabel: z.string().optional(),
  status,
  createdAt: iso,
  updatedAt: iso,
  events: z.array(z.object({ status, at: iso, note: z.string().optional() })),
  /** What support asked for, while the status is `awaiting_info`. */
  infoRequest: z.string().optional(),
  photoCount: z.number().int(),
  messages: z.array(
    z.object({
      id: z.string(),
      from: z.enum(['support', 'me']),
      text: z.string(),
      at: iso,
      photoCount: z.number().int().optional(),
    }),
  ),
});
export type PhoneComplaint = z.infer<typeof phoneComplaint>;

export const blockRow = z.object({
  /** The blocked person's user id. */
  id: z.string(),
  name: z.string(),
  at: iso,
});
export const blockBody = z.object({ userId: z.uuid() });
export const reportBody = z.object({ reason: z.string().trim().min(1).max(60) });
