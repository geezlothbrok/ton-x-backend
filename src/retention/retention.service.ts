import { Injectable, Logger } from '@nestjs/common';
import { AuditService, type AuditActor } from '../audit/audit.service.js';
import { relatedOf } from '../complaints/admin-complaints.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import {
  AUDIT_KEEP_DAYS,
  AUDIT_PER_SWEEP,
  COMPLAINT_KEEP_DAYS,
  COMPLAINTS_PER_SWEEP,
  daysBefore,
  EMAIL_KEEP_DAYS,
  EMAILS_PER_SWEEP,
  LEFTOVER_HOUR,
  LEFTOVER_MIN_AGE_HOURS,
  LEFTOVERS_PER_SWEEP,
  STORED_PREFIXES,
} from './retention.rules.js';

/** The deletion job in the audit log. */
export const RETENTION_ACTOR: AuditActor = {
  type: 'system',
  id: null,
  role: 'Retention',
  name: 'Automatic deletion',
};

/**
 * Deletes what the owner decided is not kept (D-035, D-036, D-088): finished complaints
 * with their messages, notes, photos and notifications 21 days after they were last
 * touched, unless an owner placed a legal hold; audit records older than 90 days; finished
 * email outbox rows after 30 days (D-100); and, once a day, stored files no record points
 * to (D-102). Every deletion is itself an audit
 * record.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger('Retention');

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  async sweep(now = new Date()) {
    const complaints = await this.complaints(now);
    const audit = await this.auditRecords(now);
    const emails = await this.oldEmails(now);
    // Listing the whole store is the heavy part: once a day is enough (D-102).
    const files = now.getUTCHours() === LEFTOVER_HOUR ? await this.leftoverFiles(now) : 0;
    if (complaints || audit || emails || files)
      this.logger.log(
        `Deleted ${complaints} complaint(s), ${audit} audit record(s), ${emails} email record(s) and ${files} leftover file(s)`,
      );
    return { complaints, audit, emails, files };
  }

  /**
   * Email outbox rows that are finished (sent, failed or skipped) and were made over 30 days
   * ago (D-100). Rows still queued or being sent stay. The deletion and its record are saved
   * together.
   */
  async oldEmails(now = new Date()): Promise<number> {
    const cutoff = daysBefore(now, EMAIL_KEEP_DAYS);
    return this.prisma.$transaction(async (tx) => {
      const n = await tx.$executeRaw`
        DELETE FROM email_outbox WHERE id IN (
          SELECT id FROM email_outbox
          WHERE status IN ('sent', 'failed', 'skipped') AND created_at < ${cutoff}
          ORDER BY created_at LIMIT ${EMAILS_PER_SWEEP}
        )`;
      if (!n) return 0;
      await this.audit.write(
        {
          actor: RETENTION_ACTOR,
          action: 'email.records_deleted',
          category: 'system',
          resource: { type: 'email_outbox', id: 'email_outbox', name: 'Sent emails' },
          outcome: 'success',
          reason: `Kept ${EMAIL_KEEP_DAYS} days (D-100)`,
          changes: [{ field: 'count', label: 'Email records deleted', after: String(n) }],
          source: 'background_job',
        },
        tx,
      );
      return n;
    });
  }

  /**
   * Stored files no row points to, written over 24 hours ago (D-102): what an upload whose
   * save failed, or a delete that could not reach the store, left behind. Only the app's
   * own folders are looked at; the bucket must belong to this environment alone.
   */
  async leftoverFiles(
    now = new Date(),
    /** Narrower folders inside the app's own (tests). */
    within: readonly string[] = STORED_PREFIXES,
  ): Promise<number> {
    if (!within.every((w) => STORED_PREFIXES.some((p) => w.startsWith(p)))) return 0;
    const before = new Date(now.getTime() - LEFTOVER_MIN_AGE_HOURS * 3_600_000);
    const gone: string[] = [];
    for (const prefix of within) {
      for await (const page of this.storage.list(prefix)) {
        const old = page.filter((f) => f.writtenAt < before).map((f) => f.key);
        if (!old.length) continue;
        const known = await this.knownKeys(old);
        for (const key of old) {
          if (known.has(key)) continue;
          gone.push(key);
          if (gone.length >= LEFTOVERS_PER_SWEEP) break;
        }
        if (gone.length >= LEFTOVERS_PER_SWEEP) break;
      }
      if (gone.length >= LEFTOVERS_PER_SWEEP) break;
    }
    if (!gone.length) return 0;
    // Checked again just before deleting: a row saved since the list was made keeps its file.
    const now2 = await this.knownKeys(gone);
    const remove = gone.filter((k) => !now2.has(k));
    if (!remove.length) return 0;
    await this.storage.removeQuietly(remove);
    await this.audit.write({
      actor: RETENTION_ACTOR,
      action: 'storage.leftovers_deleted',
      category: 'system',
      resource: { type: 'storage', id: 'files', name: 'Stored files' },
      outcome: 'success',
      reason: `No record points to them, written over ${LEFTOVER_MIN_AGE_HOURS} hours ago (D-102)`,
      changes: [{ field: 'count', label: 'Files deleted', after: String(remove.length) }],
      source: 'background_job',
    });
    return remove.length;
  }

  /** Which of these stored files a row still points to. */
  private async knownKeys(keys: string[]): Promise<Set<string>> {
    const where = { storageKey: { in: keys } };
    const select = { storageKey: true } as const;
    const [papers, renewals, evidence, complaints, loads, faces] = await Promise.all([
      this.prisma.driverFile.findMany({ where, select }),
      this.prisma.paperRenewal.findMany({ where, select }),
      this.prisma.tripEvidence.findMany({ where, select }),
      this.prisma.complaintPhoto.findMany({ where, select }),
      this.prisma.bookingPhoto.findMany({ where, select }),
      this.prisma.customerProfile.findMany({
        where: { photoKey: { in: keys } },
        select: { photoKey: true },
      }),
    ]);
    return new Set(
      [...papers, ...renewals, ...evidence, ...complaints, ...loads]
        .map((r) => r.storageKey)
        .concat(faces.map((f) => f.photoKey))
        .filter((k): k is string => !!k),
    );
  }

  /** Finished, not held, and nothing new for 21 days. One transaction per complaint. */
  async complaints(now = new Date()): Promise<number> {
    const cutoff = daysBefore(now, COMPLAINT_KEEP_DAYS);
    const due = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM complaints c
      WHERE c.status IN ('resolved', 'rejected', 'closed') AND c.held_at IS NULL
        AND GREATEST(
          c.created_at,
          (SELECT max(e.at) FROM complaint_events e WHERE e.complaint_id = c.id),
          (SELECT max(m.at) FROM complaint_messages m WHERE m.complaint_id = c.id)
        ) < ${cutoff}
      ORDER BY c.created_at, c.id
      LIMIT ${COMPLAINTS_PER_SWEEP}`;
    let deleted = 0;
    for (const { id } of due) {
      const keys = await this.prisma.$transaction(async (tx) => {
        // Checked again under the lock: a hold, a reopening or a message since the list
        // was made keeps it. A complaint someone is changing right now waits for next time.
        const [still] = await tx.$queryRaw<{ id: string }[]>`
          SELECT c.id FROM complaints c
          WHERE c.id = ${id}::uuid
            AND c.status IN ('resolved', 'rejected', 'closed') AND c.held_at IS NULL
            AND GREATEST(
              c.created_at,
              (SELECT max(e.at) FROM complaint_events e WHERE e.complaint_id = c.id),
              (SELECT max(m.at) FROM complaint_messages m WHERE m.complaint_id = c.id)
            ) < ${cutoff}
          FOR UPDATE OF c SKIP LOCKED`;
        if (!still) return null;
        const c = await tx.complaint.findUniqueOrThrow({
          where: { id },
          include: {
            photos: { select: { storageKey: true } },
            _count: { select: { messages: true, notes: true, photos: true } },
          },
        });
        // The apps' "support wrote" notifications open this complaint; they go with it.
        const { count: notices } = await tx.notification.deleteMany({
          where: { kind: 'complaint_update', link: { path: ['params', 'id'], equals: id } },
        });
        await tx.complaint.delete({ where: { id } });
        await this.audit.write(
          {
            actor: RETENTION_ACTOR,
            action: 'complaint.deleted',
            category: 'complaint',
            resource: { type: 'complaint', id, name: String(c.reference) },
            outcome: 'success',
            reason: `Kept ${COMPLAINT_KEEP_DAYS} days after it was finished (D-036)`,
            changes: [
              { field: 'messages', label: 'Messages deleted', after: String(c._count.messages) },
              { field: 'notes', label: 'Team notes deleted', after: String(c._count.notes) },
              { field: 'photos', label: 'Photos deleted', after: String(c._count.photos) },
              { field: 'notifications', label: 'Notifications deleted', after: String(notices) },
            ],
            source: 'background_job',
            related: relatedOf(c),
          },
          tx,
        );
        return c.photos.flatMap((p) => (p.storageKey ? [p.storageKey] : []));
      });
      if (!keys) continue;
      deleted++;
      // Files go after the rows are gone; a file that cannot be removed is logged.
      if (keys.length) await this.storage.removeQuietly(keys);
    }
    return deleted;
  }

  /**
   * Audit records older than 90 days, oldest first. Only records before the first one that
   * is kept are deleted, so the remaining chain has no gaps and its tamper check still
   * passes. The deletion and its own record are saved together.
   */
  async auditRecords(now = new Date()): Promise<number> {
    const cutoff = daysBefore(now, AUDIT_KEEP_DAYS);
    return this.prisma.$transaction(async (tx) => {
      const [bound] = await tx.$queryRaw<{ first_kept: bigint | null; last: bigint | null }[]>`
        SELECT
          (SELECT min(seq) FROM audit_events WHERE occurred_at >= ${cutoff}) AS first_kept,
          (SELECT max(seq) FROM audit_events) AS last`;
      if (bound?.last == null) return 0;
      const below = bound.first_kept ?? bound.last + 1n;
      const gone = await tx.$queryRaw<{ seq: bigint; occurred_at: Date }[]>`
        DELETE FROM audit_events WHERE seq IN (
          SELECT seq FROM audit_events WHERE seq < ${below} ORDER BY seq LIMIT ${AUDIT_PER_SWEEP}
        )
        RETURNING seq, occurred_at`;
      if (!gone.length) return 0;
      let first = gone[0];
      let last = gone[0];
      for (const g of gone) {
        if (g.seq < first.seq) first = g;
        if (g.seq > last.seq) last = g;
      }
      await this.audit.write(
        {
          actor: RETENTION_ACTOR,
          action: 'audit.records_deleted',
          category: 'system',
          resource: { type: 'audit_log', id: 'audit_events', name: 'Audit log' },
          outcome: 'success',
          reason: `Kept ${AUDIT_KEEP_DAYS} days (D-035)`,
          changes: [
            { field: 'count', label: 'Records deleted', after: String(gone.length) },
            {
              field: 'from',
              label: 'Oldest deleted',
              after: `#${first.seq} · ${first.occurred_at.toISOString()}`,
            },
            {
              field: 'to',
              label: 'Newest deleted',
              after: `#${last.seq} · ${last.occurred_at.toISOString()}`,
            },
          ],
          source: 'background_job',
        },
        tx,
      );
      return gone.length;
    });
  }
}
