import { ukDate } from '../common/dates.js';

/**
 * Complaint, review and category rules (D-018, D-060), kept apart from the database so they
 * can be tested alone. The admin dashboard's development mock (complaintsMock.ts) follows
 * the same rules; the server is the one that decides.
 */

export const COMPLAINT_STATUSES = [
  'submitted',
  'received',
  'under_review',
  'awaiting_info',
  'escalated',
  'resolved',
  'rejected',
  'closed',
] as const;
export type ComplaintStatusName = (typeof COMPLAINT_STATUSES)[number];

export const PARTY_ROLES = ['customer', 'driver'] as const;
export type PartyRoleName = (typeof PARTY_ROLES)[number];

/** Resolved, rejected and closed complaints are finished. */
export const isOpenStatus = (s: ComplaintStatusName) =>
  s !== 'resolved' && s !== 'rejected' && s !== 'closed';

/** Same names as the apps and the dashboard (for audit records). */
export const STATUS_LABEL: Record<ComplaintStatusName, string> = {
  submitted: 'New',
  received: 'Received',
  under_review: 'Under review',
  awaiting_info: 'Needs info',
  escalated: 'Escalated',
  resolved: 'Resolved',
  rejected: 'Rejected',
  closed: 'Closed',
};

/** A status the viewer can move the complaint to now, and what the note is. */
export interface ComplaintStep {
  to: ComplaintStatusName;
  label: string;
  note: 'none' | 'to_person' | 'team';
}

const ASK: ComplaintStep = { to: 'awaiting_info', label: 'Ask for information', note: 'to_person' };
const ESCALATE: ComplaintStep = { to: 'escalated', label: 'Escalate', note: 'team' };
const RESOLVE: ComplaintStep = { to: 'resolved', label: 'Resolve', note: 'to_person' };
const REJECT: ComplaintStep = { to: 'rejected', label: 'Reject', note: 'to_person' };
const WORK = [ASK, ESCALATE, RESOLVE, REJECT];

export const REOPEN_LABEL = 'Reopen';
export const SEND_BACK_LABEL = 'Send back to the team';

/**
 * What a staff member may do next with a complaint in this status (D-018). Only staff
 * with complaints.handle move complaints; an escalated one needs complaints.escalated.
 */
export function stepsFor(
  status: ComplaintStatusName,
  permissions: readonly string[],
): ComplaintStep[] {
  if (!permissions.includes('complaints.handle')) return [];
  switch (status) {
    case 'submitted':
      return [{ to: 'received', label: 'Mark received', note: 'none' }];
    case 'received':
      return [{ to: 'under_review', label: 'Start review', note: 'none' }, ...WORK];
    case 'under_review':
      return [...WORK];
    case 'awaiting_info':
      return [
        { to: 'under_review', label: 'Back to review', note: 'none' },
        ESCALATE,
        RESOLVE,
        REJECT,
      ];
    case 'escalated':
      return permissions.includes('complaints.escalated')
        ? [RESOLVE, REJECT, { to: 'under_review', label: SEND_BACK_LABEL, note: 'team' }]
        : [];
    case 'resolved':
    case 'rejected':
      return [
        { to: 'closed', label: 'Close complaint', note: 'none' },
        { to: 'under_review', label: REOPEN_LABEL, note: 'team' },
      ];
    default:
      return [];
  }
}

/** The audit action for a status change ("complaint.reopened", "complaint.escalated"…). */
export const statusAction = (step: ComplaintStep) =>
  `complaint.${step.label === REOPEN_LABEL ? 'reopened' : step.to}`;

/** Categories that are always offered ("Something else"): they cannot be hidden. */
export const KEEP_CATEGORIES: ReadonlySet<string> = new Set(['other', 'd-other']);

/** The first line of what happened, for lists: up to the first full stop or line break. */
export function titleOf(description: string): string {
  const text = description.trim();
  const first = text.split(/[.\n]/)[0]?.trim() || text;
  return first.length > 40 ? `${first.slice(0, 39)}…` : first;
}

/** Days a complaint counts as "earlier" or "recent". */
export const EARLIER_DAYS = 90;
export const TREND_DAYS = 30;

// ——— What the person who complained sees (Spec §19 D) ———

export interface StoredEvent {
  status: ComplaintStatusName;
  at: Date;
  note: string | null;
  toPerson: boolean;
}

export interface StoredMessage {
  id: string;
  sender: 'person' | 'about' | 'staff';
  audience: 'person' | 'about' | 'both' | null;
  text: string;
  at: Date;
  photoCount: number;
}

/** The status history, oldest first; a note only when it was written for the person. */
export const phoneEvents = (events: StoredEvent[]) =>
  events.map((e) => ({
    status: e.status,
    at: e.at.toISOString(),
    ...(e.toPerson && e.note && { note: e.note }),
  }));

/** What support asked for, while the complaint waits for the person. */
export function infoRequestOf(status: ComplaintStatusName, events: StoredEvent[]) {
  if (status !== 'awaiting_info') return undefined;
  const ask = [...events].reverse().find((e) => e.status === 'awaiting_info');
  return ask?.toPerson && ask.note ? ask.note : undefined;
}

/** Support's messages to the person and the person's own; nothing written to the other side. */
export const phoneMessages = (messages: StoredMessage[]) =>
  messages.flatMap((m) => {
    const mine = m.sender === 'person';
    const toThem = m.sender === 'staff' && (m.audience === 'person' || m.audience === 'both');
    if (!mine && !toThem) return [];
    return [
      {
        id: m.id,
        from: mine ? ('me' as const) : ('support' as const),
        text: m.text,
        at: m.at.toISOString(),
        ...(m.photoCount > 0 && { photoCount: m.photoCount }),
      },
    ];
  });

/** A message that is only photos: "Sent a photo", "Sent 3 photos". */
export const photosText = (n: number) => (n === 1 ? 'Sent a photo' : `Sent ${n} photos`);

/** The automatic note when the person answers a request for information. */
export const ANSWERED_NOTE = 'Thank you for the information. We are looking at it.';

// ——— Reviews (Spec §19 B, D-018: never removed silently) ———

export const HIDE_REASONS = {
  personal_details: 'Personal details',
  threats: 'Threats or harassment',
  discrimination: 'Discrimination',
  spam: 'Spam or advertising',
  untrue: 'Known to be untrue',
  other: 'Something else',
} as const;
export type HideReason = keyof typeof HIDE_REASONS;

/** The reasons the customer app offers for reporting a review, in words for moderators. */
const REPORT_REASONS: Record<string, string> = {
  threats: 'Threats or harassment',
  discrimination: 'Discrimination',
  'personal-info': 'Personal details',
  false: 'Not true',
  spam: 'Spam or advertising',
};
export const reportReasonLabel = (reason: string) => REPORT_REASONS[reason] ?? reason;

export type ModeratedState = 'published' | 'held' | 'hidden';
export type ReviewDecisionName = 'show' | 'keep' | 'hide';

/** Waiting for a moderator: held by the server, or shown with reports since the last decision. */
export const toCheck = (state: ModeratedState, openReports: number) =>
  state === 'held' || (state === 'published' && openReports > 0);

/** Whether a moderator can make this decision now (otherwise someone already decided). */
export function reviewDecisionAllowed(
  decision: ReviewDecisionName,
  state: ModeratedState,
  openReports: number,
) {
  return (
    (decision === 'show' && (state === 'held' || state === 'hidden')) ||
    (decision === 'keep' && state === 'published' && openReports > 0) ||
    (decision === 'hide' && state !== 'hidden')
  );
}

/** "Ama's 2-star review of Kwame Mensah": the review's name in audit records. */
export const reviewName = (by: string, stars: number, about: string) =>
  `${by.trim().split(/\s+/)[0] || 'Someone'}'s ${stars}-star review of ${about}`;

/** "November", for the review on the driver's page (Ghana time = UTC). */
export const monthOf = (d: Date) =>
  d.toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });

/** "Abossey Okai to Tema, 8 Dec" (Ghana time = UTC). */
export const tripLabelOf = (from: string, to: string, at: Date) =>
  `${from} to ${to}, ${ukDate(at, { day: 'numeric', month: 'short', timeZone: 'UTC' })}`;
