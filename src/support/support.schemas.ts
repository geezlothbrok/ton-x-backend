import { z } from 'zod';
import { party } from '../complaints/complaints.schemas.js';
import { SUPPORT_STATUSES, TEXT_MAX } from './support.rules.js';

/**
 * Support chat (D-038). The shapes match the apps' types: admin
 * `features/support/types.ts`, customer `features/support/types.ts` (`SupportMessage`) and
 * driver `features/account/types.ts` (`SupportChatMessage`).
 */

const iso = z.iso.datetime();
const status = z.enum(SUPPORT_STATUSES);

// ——— Phone apps ———

export const chatMessage = z.object({
  id: z.string(),
  from: z.enum(['support', 'me']),
  text: z.string(),
  at: iso,
});
export type ChatMessage = z.infer<typeof chatMessage>;

export const sendBody = z.object({ text: z.string().trim().max(TEXT_MAX) });

// ——— Admin: answers ———

export const supportRow = z.object({
  id: z.string(),
  /** The number people quote on the phone ("2001"). */
  reference: z.number().int(),
  from: party,
  /** The start of the first message (the chat has no subject). */
  about: z.string(),
  tripId: z.string().optional(),
  createdAt: iso,
  /** When the last message was sent, by either side. */
  lastAt: iso,
  status,
  urgent: z.boolean(),
  /** The staff member who wrote last, if any. */
  lastStaff: z.string().optional(),
});

export const supportRequest = supportRow.extend({
  messages: z.array(
    z.object({
      id: z.string(),
      from: z.enum(['person', 'staff']),
      /** The staff member's name, on staff messages. */
      staff: z.string().optional(),
      text: z.string(),
      at: iso,
    }),
  ),
  /** Masked ("024 *** 0199"): support calls through the trip or the person's page. */
  phone: z.string(),
  trip: z.object({ id: z.string(), route: z.string(), date: iso }).optional(),
  closed: z.object({ by: z.string(), at: iso }).optional(),
});

export const supportList = z.object({
  rows: z.array(supportRow),
  /** Requests with this status, from and search (the rows are one page of them). */
  total: z.number().int(),
  /** Every request by status, for the `from` asked for (not narrowed by the search). */
  counts: z.object({
    open: z.number().int(),
    waiting: z.number().int(),
    closed: z.number().int(),
  }),
});

// ——— Admin: requests ———

export const supportQuery = z.object({
  status: status.default('open'),
  from: z.enum(['all', 'customer', 'driver']).default('all'),
  /** Number, name, trip or words from the first message. */
  q: z.string().max(80).default(''),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type SupportQuery = z.infer<typeof supportQuery>;

export const replyBody = z.object({ text: z.string().trim().max(TEXT_MAX) });
export const statusBody = z.object({ to: z.enum(['open', 'closed']) });
export const levelBody = z.object({ urgent: z.boolean() });
