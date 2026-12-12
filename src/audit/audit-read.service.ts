import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { z } from 'zod';
import { UNNAMED_DRIVER } from '../accounts/views.js';
import { staffActor } from '../admin-auth/actor.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { csvText } from '../common/csv.js';
import { PrismaService } from '../database/prisma.service.js';
import type { AuditEvent as Row, Prisma, Staff } from '../generated/prisma/client.js';
import { REDIS } from '../redis/redis.module.js';
import { AuditService, type AuditChange } from './audit.service.js';
import { summaryOf } from './audit.summary.js';
import type {
  ACTOR_TYPES,
  AUDIT_CATEGORIES,
  AUDIT_OUTCOMES,
  HISTORY_SUBJECTS,
  auditEvent,
  auditHistory,
  auditList,
  auditRow,
  teamChanges,
} from './audit.views.js';

export interface AuditFilters {
  /** YYYY-MM-DD, inclusive. Accra is on UTC all year, so a day is a UTC day. */
  from: string;
  to: string;
  actor: 'all' | (typeof ACTOR_TYPES)[number];
  category: 'all' | (typeof AUDIT_CATEGORIES)[number];
  outcome: 'all' | (typeof AUDIT_OUTCOMES)[number];
  q: string;
}
type Subject = (typeof HISTORY_SUBJECTS)[number];

/** What this staff member may see in the log (D-035). */
interface Viewer {
  staff: Staff;
  sensitive: boolean;
  security: boolean;
}

const EXPORT_MAX = 10_000;
const HISTORY_MAX = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE = /^\+?\d[\d\s]{6,}$/;
const ACTOR_LABEL = { customer: 'Customers', driver: 'Drivers', admin: 'Staff', system: 'System' };
/** Views, not changes: left out of Team "Recent changes". */
const NOT_CHANGES = ['staff.signed_in', 'staff.signed_out', 'driver.papers_viewed'];

const dayStart = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
const nextDay = (ymd: string) => new Date(dayStart(ymd).getTime() + 86_400_000);
const changesOf = (r: Row) =>
  Array.isArray(r.changes) ? (r.changes as unknown as AuditChange[]) : [];
const sourceOf = (r: Row) => r.source.replace(/_/g, '-') as z.infer<typeof auditEvent>['source'];

/**
 * Reads the audit log for the dashboard (Spec §22, D-035). Nothing here changes or deletes a
 * record. Reading is itself recorded: a search once a minute per distinct search, opening
 * personal details once every 10 minutes per record, and every export.
 */
@Injectable()
export class AuditReadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  viewer(staff: Staff): Viewer {
    return {
      staff,
      sensitive: staff.permissions.includes('audit.view_sensitive'),
      security: staff.permissions.includes('audit.view_security'),
    };
  }

  async list(
    v: Viewer,
    f: AuditFilters,
    limit: number,
    client: ClientInfo,
  ): Promise<z.infer<typeof auditList>> {
    const where = await this.where(f, v);
    const [rows, total, securityHidden] = await Promise.all([
      this.prisma.auditEvent.findMany({
        where: this.visible(where, v),
        orderBy: { seq: 'desc' },
        take: limit,
      }),
      this.prisma.auditEvent.count({ where: this.visible(where, v) }),
      v.security
        ? 0
        : this.prisma.auditEvent.count({ where: { AND: [where, { security: true }] } }),
    ]);
    await this.noteSearch(v, JSON.stringify(f), `${this.words(f)} (${total} found)`, client);
    const named = await this.laterNames(rows);
    return { rows: rows.map((r) => this.row(r, named)), total, securityHidden };
  }

  async event(v: Viewer, id: string, client: ClientInfo): Promise<z.infer<typeof auditEvent>> {
    const r = UUID.test(id) ? await this.prisma.auditEvent.findUnique({ where: { id } }) : null;
    if (!r) throw apiError(404, 'NOT_FOUND');
    if (r.security && !v.security) throw apiError(403, 'SECURITY_HIDDEN');

    const changes = changesOf(r);
    const hasPersonal =
      Boolean(r.ip || r.device) || changes.some((c) => c.personal) || PHONE.test(r.resourceId);
    if (hasPersonal && v.sensitive) {
      const fresh = await this.redis.set(`audit:viewed:${v.staff.id}:${id}`, '1', 'EX', 600, 'NX');
      if (fresh) {
        await this.audit.write({
          actor: staffActor(v.staff),
          action: 'audit.sensitive_viewed',
          category: 'security',
          resource: { type: 'audit_log', id },
          outcome: 'success',
          security: true,
          source: 'admin_dashboard',
          client,
          related: { staffId: v.staff.id },
        });
      }
    }

    const [breaks, linked, names] = await Promise.all([
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM audit_chain_breaks(${r.seq - 1n}::bigint, 3)`,
      r.correlationId
        ? this.prisma.auditEvent.findMany({
            where: this.visible({ correlationId: r.correlationId, NOT: { id: r.id } }, v),
            orderBy: { seq: 'asc' },
            take: 50,
          })
        : [],
      this.names(r),
    ]);
    const named = await this.laterNames([r, ...linked]);
    const hideId = !v.sensitive && PHONE.test(r.resourceId);
    return {
      ...this.row(r, named),
      resource: {
        type: r.resourceType.replace(/_/g, '-'),
        id: hideId ? 'Hidden' : r.resourceId,
        ...(r.resourceName && { name: r.resourceName }),
      },
      ...(r.reason && { reason: r.reason }),
      changes: changes.map((c) =>
        c.personal && !v.sensitive
          ? { label: c.label, before: null, after: null, personal: true, hidden: true }
          : {
              label: c.label,
              before: c.before ?? null,
              after: c.after ?? null,
              ...(c.personal && { personal: true }),
            },
      ),
      source: sourceOf(r),
      requestId: r.requestId ?? '',
      correlationId: r.correlationId ?? '',
      related: {
        ...(r.bookingId && { bookingId: r.bookingId }),
        ...(r.tripId && { tripId: r.tripId }),
        ...(r.customerId && { customerId: r.customerId }),
        ...(r.driverId && { driverId: r.driverId }),
        ...(r.vehicleId && { vehicleId: r.vehicleId }),
        ...(r.staffId && { staffId: r.staffId }),
      },
      names,
      ...(v.sensitive && (r.ip || r.device)
        ? { network: { ip: r.ip ?? '', device: r.device ?? '' } }
        : {}),
      ...(!v.sensitive && (r.ip || r.device) ? { networkHidden: true } : {}),
      hash: r.hash,
      prevHash: r.prevHash,
      chainOk: (breaks[0]?.n ?? 0) === 0,
      linked: linked.map((x) => this.row(x, named)),
    };
  }

  async history(
    v: Viewer,
    subject: Subject,
    id: string,
    client: ClientInfo,
  ): Promise<z.infer<typeof auditHistory>> {
    const about: Prisma.AuditEventWhereInput =
      subject === 'customer'
        ? { customerId: UUID.test(id) ? id : undefined }
        : subject === 'driver'
          ? { driverId: UUID.test(id) ? id : undefined }
          : subject === 'staff'
            ? { staffId: UUID.test(id) ? id : undefined }
            : subject === 'booking'
              ? { OR: [{ bookingId: id }, { tripId: id }] }
              : { vehicleId: id };
    const isPerson = subject === 'customer' || subject === 'driver' || subject === 'staff';
    if (isPerson && !UUID.test(id)) throw apiError(404, 'NOT_FOUND');
    const where: Prisma.AuditEventWhereInput = isPerson ? { OR: [about, { actorId: id }] } : about;
    const [rows, all] = await Promise.all([
      this.prisma.auditEvent.findMany({
        where: this.visible(where, v),
        orderBy: { seq: 'desc' },
        take: HISTORY_MAX,
      }),
      this.prisma.auditEvent.count({ where }),
    ]);
    const shown = await this.prisma.auditEvent.count({ where: this.visible(where, v) });
    const named = await this.laterNames(rows);
    const name = (await this.subjectName(subject, id)) ?? (all ? 'Deleted account' : undefined);
    if (!name) throw apiError(404, 'NOT_FOUND');
    await this.noteSearch(
      v,
      `history:${subject}:${id}`,
      `history of ${name} (${shown} found)`,
      client,
    );
    return {
      subject,
      id,
      name,
      rows: rows.reverse().map((r) => this.row(r, named)),
      securityHidden: all - shown,
    };
  }

  async csv(v: Viewer, f: AuditFilters, client: ClientInfo): Promise<string> {
    const rows = await this.prisma.auditEvent.findMany({
      where: this.visible(await this.where(f, v), v),
      orderBy: { seq: 'desc' },
      take: EXPORT_MAX,
    });
    const named = await this.laterNames(rows);
    const head = [
      'Event',
      'Time (UTC)',
      'Actor type',
      'Actor',
      'Actor id',
      'Role',
      'Action',
      'Kind',
      'Result',
      'Summary',
      'Resource',
      'Resource id',
      'Reason',
      'Changes',
      'Source',
      'Request id',
      'Correlation id',
      'Booking',
      'Customer',
      'Driver',
      'Truck',
      ...(v.sensitive ? ['IP address', 'Device'] : []),
      'Hash',
    ];
    const lines = rows.map((r) => {
      const changes = changesOf(r)
        .map((c) =>
          c.personal && !v.sensitive
            ? `${c.label}: hidden`
            : `${c.label}: ${c.before ?? '–'} → ${c.after ?? '–'}`,
        )
        .join('; ');
      return [
        r.id,
        r.occurredAt.toISOString(),
        r.actorType,
        this.actorName(r, named),
        r.actorId,
        r.actorRole,
        r.action,
        r.category,
        r.outcome,
        this.summary(r),
        r.resourceType,
        !v.sensitive && PHONE.test(r.resourceId) ? 'Hidden' : r.resourceId,
        r.reason,
        changes,
        sourceOf(r),
        r.requestId,
        r.correlationId,
        r.bookingId ?? r.tripId,
        r.customerId,
        r.driverId,
        r.vehicleId,
        ...(v.sensitive ? [r.ip, r.device] : []),
        r.hash,
      ];
    });
    await this.audit.write({
      actor: staffActor(v.staff),
      action: 'audit.exported',
      category: 'security',
      resource: { type: 'audit_log', id: 'audit' },
      outcome: 'success',
      reason: `${rows.length} records: ${this.words(f)}`,
      security: true,
      source: 'admin_dashboard',
      changes: [
        {
          field: 'personal',
          label: 'Personal details included',
          before: null,
          after: v.sensitive ? 'Yes' : 'No',
        },
      ],
      client,
      related: { staffId: v.staff.id },
    });
    return csvText([head, ...lines]);
  }

  /** Team "Recent changes": what staff changed (not sign-ins, views, searches or security records). */
  async teamChanges(limit: number): Promise<z.infer<typeof teamChanges>> {
    const where: Prisma.AuditEventWhereInput = {
      actorType: 'admin',
      security: false,
      NOT: [{ action: { startsWith: 'audit.' } }, { action: { in: NOT_CHANGES } }],
    };
    const [rows, total] = await Promise.all([
      this.prisma.auditEvent.findMany({ where, orderBy: { seq: 'desc' }, take: limit }),
      this.prisma.auditEvent.count({ where }),
    ]);
    return {
      rows: rows.map((r) => ({
        id: r.id,
        who: r.actorName,
        what: this.summary(r),
        at: r.occurredAt.toISOString(),
      })),
      total,
    };
  }

  // ——— Helpers ———

  private async where(f: AuditFilters, v: Viewer): Promise<Prisma.AuditEventWhereInput> {
    const q = f.q.trim();
    const and: Prisma.AuditEventWhereInput[] = [
      { occurredAt: { gte: dayStart(f.from), lt: nextDay(f.to) } },
    ];
    if (f.actor !== 'all') and.push({ actorType: f.actor });
    if (f.category !== 'all') and.push({ category: f.category });
    if (f.outcome !== 'all') and.push({ outcome: f.outcome });
    if (q) {
      const like = { contains: q, mode: 'insensitive' as const };
      const or: Prisma.AuditEventWhereInput[] = [
        { actorName: like },
        { resourceName: like },
        { action: like },
        { requestId: q },
        { correlationId: q },
        { bookingId: like },
        { tripId: like },
        { vehicleId: like },
      ];
      // A phone number is personal: only staff who may see personal details can search by it.
      if (v.sensitive || !PHONE.test(q)) or.push({ resourceId: like });
      if (UUID.test(q)) {
        or.push({ id: q }, { actorId: q }, { customerId: q }, { driverId: q }, { staffId: q });
      }
      // Records written before the driver's name was known are found by the name shown for them.
      const drivers = await this.prisma.driverProfile.findMany({
        where: { fullName: like },
        select: { userId: true },
        take: 50,
      });
      if (drivers.length) {
        or.push({
          actorType: 'driver',
          actorName: UNNAMED_DRIVER,
          actorId: { in: drivers.map((d) => d.userId) },
        });
      }
      and.push({ OR: or });
    }
    return { AND: and };
  }

  private visible(where: Prisma.AuditEventWhereInput, v: Viewer): Prisma.AuditEventWhereInput {
    return v.security ? where : { AND: [where, { security: false }] };
  }

  private summary(r: Row) {
    return summaryOf({
      action: r.action,
      actorType: r.actorType,
      actorId: r.actorId,
      resourceType: r.resourceType,
      resourceId: r.resourceId,
      resourceName: r.resourceName,
      reason: r.reason,
      changes: changesOf(r),
      staffId: r.staffId,
    });
  }

  /**
   * A driver's records from before their name was known (paper photos sent before the form)
   * keep the name "Driver". Staff see the driver's current name instead; the stored record,
   * and its hash, stay as written. A deleted driver has no profile, so stays "Driver".
   */
  private async laterNames(rows: Row[]): Promise<Map<string, string>> {
    const ids = [
      ...new Set(
        rows.flatMap((r) =>
          r.actorType === 'driver' && r.actorName === UNNAMED_DRIVER && r.actorId
            ? [r.actorId]
            : [],
        ),
      ),
    ];
    if (!ids.length) return new Map();
    const found = await this.prisma.driverProfile.findMany({
      where: { userId: { in: ids }, fullName: { not: null } },
      select: { userId: true, fullName: true },
    });
    return new Map(found.flatMap((p) => (p.fullName ? [[p.userId, p.fullName] as const] : [])));
  }

  private actorName(r: Row, named: Map<string, string>): string {
    return r.actorType === 'driver' && r.actorName === UNNAMED_DRIVER && r.actorId
      ? (named.get(r.actorId) ?? r.actorName)
      : r.actorName;
  }

  private row(r: Row, named: Map<string, string>): z.infer<typeof auditRow> {
    return {
      id: r.id,
      occurredAt: r.occurredAt.toISOString(),
      actor: {
        id: r.actorId ?? 'unknown',
        type: r.actorType,
        role: r.actorRole,
        name: this.actorName(r, named),
      },
      action: r.action,
      category: r.category,
      summary: this.summary(r),
      outcome: r.outcome,
      security: r.security,
    };
  }

  private words(f: AuditFilters) {
    const parts = [f.from === f.to ? f.from : `${f.from} to ${f.to}`];
    if (f.actor !== 'all') parts.push(ACTOR_LABEL[f.actor]);
    if (f.category !== 'all') parts.push(f.category);
    if (f.outcome !== 'all') parts.push(f.outcome);
    if (f.q.trim()) parts.push(`"${f.q.trim().slice(0, 80)}"`);
    return parts.join(', ');
  }

  /** One security record per distinct search a minute, so paging and refreshing do not flood the log. */
  private async noteSearch(v: Viewer, key: string, words: string, client: ClientInfo) {
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 32);
    const fresh = await this.redis.set(`audit:search:${v.staff.id}:${digest}`, '1', 'EX', 60, 'NX');
    if (!fresh) return;
    await this.audit.write({
      actor: staffActor(v.staff),
      action: 'audit.searched',
      category: 'security',
      resource: { type: 'audit_log', id: 'audit' },
      outcome: 'success',
      reason: words,
      security: true,
      source: 'admin_dashboard',
      client,
      related: { staffId: v.staff.id },
    });
  }

  private async names(r: Row): Promise<z.infer<typeof auditEvent>['names']> {
    const [customer, driver, staff] = await Promise.all([
      r.customerId ? this.subjectName('customer', r.customerId) : undefined,
      r.driverId ? this.subjectName('driver', r.driverId) : undefined,
      r.staffId ? this.subjectName('staff', r.staffId) : undefined,
    ]);
    return {
      ...(customer && { customer }),
      ...(driver && { driver }),
      ...(staff && { staff }),
    };
  }

  private async subjectName(subject: Subject, id: string): Promise<string | undefined> {
    if (subject === 'booking' || subject === 'vehicle') return id;
    if (!UUID.test(id)) return undefined;
    if (subject === 'staff') {
      return (await this.prisma.staff.findUnique({ where: { id } }))?.fullName;
    }
    const profile =
      subject === 'customer'
        ? await this.prisma.customerProfile.findUnique({ where: { userId: id } })
        : await this.prisma.driverProfile.findUnique({ where: { userId: id } });
    return profile ? (profile.fullName ?? 'No name yet') : undefined;
  }
}
