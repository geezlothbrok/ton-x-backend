import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { driverActor } from '../accounts/views.js';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { Prisma, type DriverApproval, type Staff } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { REDIS } from '../redis/redis.module.js';
import {
  fromPaperKind,
  isoDay,
  PAPER_INFO,
  paperState,
  toFileKind,
  toPaperKind,
} from '../registration/papers.js';
import { SmsSender } from '../sms/sms.module.js';
import type { CheckedPhoto } from '../storage/photo.js';
import { StorageService } from '../storage/storage.service.js';
import type { RenewedPaper } from './renewals.views.js';

type Tx = Prisma.TransactionClient;

/** Shared with registration photos: one limit for everything a driver uploads. */
const UPLOADS_PER_HOUR = 60;
/** One "papers opened" audit record per staff member and driver per 10 minutes (as AReview). */
const VIEW_RECORD_SECONDS = 600;

const day = (s: string) => new Date(`${s}T00:00:00Z`);
const longDate = (d: Date) =>
  d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });

const include = {
  driver: { include: { user: true, vehicle: { include: { truckType: true } } } },
  current: true,
  decidedBy: true,
} satisfies Prisma.PaperRenewalInclude;
type Row = Prisma.PaperRenewalGetPayload<{ include: typeof include }>;

/**
 * Renewed papers (D-047): an approved driver sends a new photo of their licence,
 * roadworthy or insurance with its end date; an admin checks it on Approvals. The paper in
 * use stays until "Looks right", so the driver keeps driving on it until it ends. Every
 * write takes the driver's row lock, so a send and a decision cannot cross.
 */
@Injectable()
export class RenewalsService {
  private readonly logger = new Logger(RenewalsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly limits: RateLimitService,
    private readonly sms: SmsSender,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  // ——— Driver ———

  /** Checked before the photo is read (and again under the lock when it is saved). */
  async beforeSend(userId: string, paper: RenewedPaper) {
    const hit = await this.limits.hit(`upload:driver:${userId}`, UPLOADS_PER_HOUR, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_UPLOADS', { retryAfter: hit.retryAfterSec });
    await this.prisma.$transaction((tx) => this.maySend(tx, userId, paper));
  }

  private async maySend(tx: Tx, userId: string, paper: RenewedPaper) {
    const rows = await tx.$queryRaw<{ approval: DriverApproval; full_name: string | null }[]>`
      SELECT approval, full_name FROM driver_profiles WHERE user_id = ${userId}::uuid FOR UPDATE`;
    const row = rows[0];
    if (!row) throw apiError(401, 'NOT_SIGNED_IN');
    // Before approval, papers are sent with the registration (PUT /drivers/me/documents).
    if (row.approval !== 'approved') throw apiError(409, 'NOT_APPROVED');
    const current = await tx.driverPaper.findUnique({
      where: { driverId_paper: { driverId: userId, paper: toPaperKind(paper) } },
    });
    if (!current) throw apiError(409, 'NOT_APPROVED');
    const waiting = await tx.paperRenewal.findFirst({
      where: { driverId: userId, paper: current.paper, status: 'waiting' },
    });
    if (waiting) throw apiError(409, 'RENEWAL_WAITING', { paper });
    return { name: row.full_name, current };
  }

  async send(
    userId: string,
    paper: RenewedPaper,
    endsOn: string,
    photo: CheckedPhoto,
    client: ClientInfo,
  ) {
    const ext = photo.type === 'image/png' ? 'png' : 'jpg';
    const key = `drivers/${userId}/renewals/${paper}/${randomUUID()}.${ext}`;
    await this.storage.put(key, photo.bytes, photo.type);
    try {
      await this.prisma.$transaction(async (tx) => {
        const { name, current } = await this.maySend(tx, userId, paper);
        await tx.paperRenewal.create({
          data: {
            driverId: userId,
            paper: current.paper,
            endsOn: day(endsOn),
            storageKey: key,
            contentType: photo.type,
            sizeBytes: photo.bytes.byteLength,
            sha256: photo.sha256,
          },
        });
        const title = PAPER_INFO[paper].title;
        await this.audit.write(
          {
            actor: driverActor(userId, name),
            action: 'driver.paper_renewed',
            category: 'account',
            resource: { type: 'driver', id: userId, name: name ?? undefined },
            outcome: 'success',
            source: 'driver_app',
            changes: [
              { field: paper, label: title, before: null, after: 'New photo sent', personal: true },
              {
                field: `${paper}.endsOn`,
                label: 'Ends',
                before: isoDay(current.endsOn),
                after: endsOn,
              },
            ],
            client,
            related: {
              driverId: userId,
              ...(current.vehicleId && { vehicleId: current.vehicleId }),
            },
          },
          tx,
        );
      });
    } catch (err) {
      await this.storage.removeQuietly([key]);
      // Two sends of the same paper at once: the database keeps one waiting.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw apiError(409, 'RENEWAL_WAITING', { paper });
      }
      throw err;
    }
    return { paper, state: 'checking' as const, endsOn };
  }

  // ——— Admin ———

  async list(limit: number) {
    const where = {
      status: 'waiting' as const,
      driver: { approval: 'approved' as const, user: { deletedAt: null } },
    };
    const [rows, total] = await Promise.all([
      this.prisma.paperRenewal.findMany({
        where,
        // The paper that ends soonest first: an ended paper keeps the driver offline.
        orderBy: [{ current: { endsOn: 'asc' } }, { sentAt: 'asc' }],
        take: limit,
        include,
      }),
      this.prisma.paperRenewal.count({ where }),
    ]);
    return { total, rows: rows.map((r) => this.rowOf(r)) };
  }

  private rowOf(r: Row) {
    const paper = fromPaperKind(r.paper) as RenewedPaper;
    const v = r.driver.vehicle;
    return {
      id: r.id,
      driverId: r.driverId,
      driver: r.driver.fullName ?? '',
      truck: v ? `${v.truckType.name} · ${v.plate}` : '',
      paper,
      title: PAPER_INFO[paper].title,
      // Approved drivers' dated papers always have an end date (checked at approval).
      currentEndsOn: isoDay(r.current.endsOn) ?? isoDay(r.endsOn)!,
      newEndsOn: isoDay(r.endsOn)!,
      sentAt: r.sentAt.toISOString(),
    };
  }

  /** One renewal with 5-minute photo links while it waits; opening it is audited. */
  async detail(staff: Staff, id: string, client: ClientInfo) {
    const view = await this.view(id);
    const first = await this.redis.set(
      `papers-viewed:${staff.id}:${view.driverId}`,
      '1',
      'EX',
      VIEW_RECORD_SECONDS,
      'NX',
    );
    if (first) {
      await this.audit.write({
        actor: staffActor(staff),
        action: 'driver.papers_viewed',
        category: 'administration',
        resource: { type: 'driver', id: view.driverId, name: view.driver },
        outcome: 'success',
        source: 'admin_dashboard',
        client,
        related: { driverId: view.driverId, staffId: staff.id },
      });
    }
    return view;
  }

  private async view(id: string) {
    const r = await this.prisma.paperRenewal.findUnique({ where: { id }, include });
    if (!r || r.driver.user.deletedAt) throw apiError(404, 'NOT_FOUND');
    const row = this.rowOf(r);
    const title = row.title.toLowerCase();
    let currentUrl: string | undefined;
    let nextUrl: string | undefined;
    if (r.status === 'waiting') {
      const file = await this.prisma.driverFile.findUnique({
        where: { driverId_kind: { driverId: r.driverId, kind: toFileKind(row.paper) } },
      });
      [currentUrl, nextUrl] = await Promise.all([
        file ? this.storage.link(file.storageKey) : undefined,
        r.storageKey ? this.storage.link(r.storageKey) : undefined,
      ]);
    }
    return {
      ...row,
      current: {
        ...(currentUrl && { photoUrl: currentUrl }),
        photoLabel: `${row.title} in use now`,
      },
      next: { ...(nextUrl && { photoUrl: nextUrl }), photoLabel: `New ${title}` },
      ...(r.status !== 'waiting' && {
        decided: {
          verdict: r.status === 'accepted' ? ('ok' as const) : ('redo' as const),
          by: r.decidedBy?.fullName ?? 'A former team member',
          at: r.decidedAt!.toISOString(),
          ...(r.message && { message: r.message }),
        },
      }),
    };
  }

  /**
   * "Looks right": the new photo and end date replace the paper in use, and the driver is
   * texted. "Ask for a new photo": the photo is deleted and the driver reads the message
   * on My documents; the paper in use is not changed.
   */
  async verdict(
    staff: Staff,
    id: string,
    body: { verdict: 'ok' | 'redo'; endsOn?: string; message?: string },
    client: ClientInfo,
  ) {
    const message = body.message?.trim() ?? '';
    if (body.verdict === 'redo' && !message) throw apiError(422, 'MESSAGE_NEEDED');
    const head = await this.prisma.paperRenewal.findUnique({
      where: { id },
      select: { driverId: true },
    });
    if (!head) throw apiError(404, 'NOT_FOUND');

    let unused: string | undefined;
    let text: { to: string; body: string } | undefined;
    await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ full_name: string | null }[]>`
        SELECT d.full_name FROM driver_profiles d JOIN users u ON u.id = d.user_id
        WHERE d.user_id = ${head.driverId}::uuid AND u.deleted_at IS NULL FOR UPDATE OF d`;
      if (!locked[0]) throw apiError(404, 'NOT_FOUND');
      const name = locked[0].full_name ?? undefined;
      const r = await tx.paperRenewal.findUniqueOrThrow({ where: { id }, include });
      if (r.status !== 'waiting') {
        throw apiError(409, 'ALREADY_DECIDED', {
          status: r.status === 'accepted' ? 'ok' : 'redo',
        });
      }
      const paper = fromPaperKind(r.paper) as RenewedPaper;
      const title = PAPER_INFO[paper].title;
      const now = new Date();
      const decided = { open: null, decidedAt: now, decidedById: staff.id, storageKey: null };
      let ends = r.endsOn;

      if (body.verdict === 'ok') {
        ends = body.endsOn ? day(body.endsOn) : r.endsOn;
        if (paperState(ends) === 'ended') throw apiError(422, 'PAPER_ENDED', { paper });
        // Frees the photo's key before the paper in use takes it over.
        await tx.paperRenewal.update({
          where: { id },
          data: { ...decided, status: 'accepted', endsOn: ends },
        });
        const where = { driverId_kind: { driverId: r.driverId, kind: toFileKind(paper) } };
        const old = await tx.driverFile.findUnique({ where });
        unused = old?.storageKey;
        const file = {
          storageKey: r.storageKey!,
          contentType: r.contentType,
          sizeBytes: r.sizeBytes,
          sha256: r.sha256,
          createdAt: now,
          vehicleId: r.current.vehicleId,
        };
        await tx.driverFile.upsert({
          where,
          create: { driverId: r.driverId, kind: toFileKind(paper), ...file },
          update: file,
        });
        await tx.driverPaper.update({
          where: { driverId_paper: { driverId: r.driverId, paper: r.paper } },
          data: { verdict: 'ok', endsOn: ends, checkedAt: now, checkedById: staff.id },
        });
        if (r.driver.user.phone) {
          text = {
            to: r.driver.user.phone,
            body: `TON X: Your new ${title.toLowerCase()} looks right. It ends on ${longDate(ends)}.`,
          };
        }
      } else {
        unused = r.storageKey ?? undefined;
        await tx.paperRenewal.update({
          where: { id },
          data: { ...decided, status: 'redo', message },
        });
      }

      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'driver.renewal_checked',
          category: 'vehicle',
          resource: { type: 'driver', id: r.driverId, name },
          outcome: 'success',
          source: 'admin_dashboard',
          ...(body.verdict === 'redo' && { reason: message }),
          changes: [
            {
              field: paper,
              label: title,
              before: 'New photo waiting',
              after: body.verdict === 'ok' ? 'Looks right' : 'New photo asked',
            },
            ...(body.verdict === 'ok'
              ? [
                  {
                    field: `${paper}.endsOn`,
                    label: 'Ends',
                    before: isoDay(r.current.endsOn),
                    after: isoDay(ends),
                  },
                ]
              : []),
          ],
          client,
          related: {
            driverId: r.driverId,
            staffId: staff.id,
            ...(r.current.vehicleId && { vehicleId: r.current.vehicleId }),
          },
        },
        tx,
      );
    });

    if (unused) await this.storage.removeQuietly([unused]);
    if (text) {
      // The paper is already in use; a text that fails is logged, never undone.
      await this.sms.send(text.to, text.body).catch((err: Error) => {
        this.logger.warn(`Could not text the driver about a renewed paper (${err.name})`);
      });
    }
    return this.view(id);
  }
}
