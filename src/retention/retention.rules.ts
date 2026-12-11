/**
 * How long records are kept (owner's decisions 2026-12-09, D-035, D-036, D-088). Ghana time
 * is UTC all year.
 */

/** A finished complaint, its messages, notes and photos: days after it was last touched. */
export const COMPLAINT_KEEP_DAYS = 21;

/** Business and security audit records. The database refuses to delete younger ones. */
export const AUDIT_KEEP_DAYS = 90;

/** At most this many complaints or audit records go in one sweep; the next sweep goes on. */
export const COMPLAINTS_PER_SWEEP = 200;
export const AUDIT_PER_SWEEP = 20_000;

const DAY = 86_400_000;

export const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * DAY);

/**
 * When a finished complaint is deleted: 21 days after its last status change or message,
 * so a late message (a new photo on a resolved complaint) starts the time again. Open
 * complaints and held ones are never deleted, so they have no date.
 */
export function complaintDeletesOn(c: {
  finished: boolean;
  held: boolean;
  createdAt: Date;
  lastEventAt?: Date | null;
  lastMessageAt?: Date | null;
}): Date | null {
  if (!c.finished || c.held) return null;
  const last = Math.max(
    c.createdAt.getTime(),
    c.lastEventAt?.getTime() ?? 0,
    c.lastMessageAt?.getTime() ?? 0,
  );
  return new Date(last + COMPLAINT_KEEP_DAYS * DAY);
}
