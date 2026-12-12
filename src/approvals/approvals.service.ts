import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { DriverApproval, Prisma, SendBackReason, Staff } from '../generated/prisma/client.js';
import { REDIS } from '../redis/redis.module.js';
import {
  daysUntil,
  fromFileKind,
  fromPaperKind,
  isoDay,
  PAPER_INFO,
  PAPERS,
  PART_NAMES,
  paperState,
  toPaperKind,
  todayInGhana,
  type PaperName,
} from '../registration/papers.js';
import { StorageService } from '../storage/storage.service.js';
import { ukDate } from '../common/dates.js';

type Tx = Prisma.TransactionClient;

const STATUS: Record<DriverApproval, 'waiting' | 'approved' | 'sent_back' | null> = {
  registering: null,
  pending: 'waiting',
  approved: 'approved',
  needs_fix: 'sent_back',
};

const VERDICT_WORDS = { unchecked: 'Not checked', ok: 'Looks right', redo: 'New photo asked' };

/** One audit record per staff member and driver per this many seconds of looking. */
const VIEW_RECORD_SECONDS = 600;

const longDate = (d: Date | null) =>
  d
    ? ukDate(d, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      })
    : '';

const day = (s: string) => new Date(`${s}T00:00:00Z`);

/**
 * New drivers waiting for approval (AApprovals, AReview, AReject; D-030, D-045). Each
 * verdict is saved at once so two admins see the same progress; every decision takes the
 * driver's row lock, so only one admin can decide.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async list(limit: number) {
    const where = { approval: 'pending' as const, user: { deletedAt: null } };
    const [rows, total] = await Promise.all([
      this.prisma.driverProfile.findMany({
        where,
        orderBy: { submittedAt: 'asc' },
        take: limit,
        include: { vehicle: { include: { truckType: true } }, files: { select: { kind: true } } },
      }),
      this.prisma.driverProfile.count({ where }),
    ]);
    return {
      total,
      rows: rows.map((d) => {
        const have = new Set(d.files.map((f) => fromFileKind(f.kind)));
        return {
          id: d.userId,
          name: d.fullName ?? '',
          truck: d.vehicle?.truckType.name ?? '',
          city: d.city ?? '',
          sentAt: d.submittedAt!.toISOString(),
          papersIn: PAPERS.filter((p) => PAPER_INFO[p].parts.every((k) => have.has(k))).length,
          papersTotal: PAPERS.length,
        };
      }),
    };
  }

  /** The applicant with their papers; opening ID papers is written to the audit log. */
  async detail(staff: Staff, id: string, client: ClientInfo) {
    const view = await this.view(id);
    const first = await this.redis.set(
      `papers-viewed:${staff.id}:${id}`,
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
        resource: { type: 'driver', id, name: view.name },
        outcome: 'success',
        source: 'admin_dashboard',
        client,
        related: { driverId: id, staffId: staff.id },
      });
    }
    return view;
  }

  private async view(id: string, db: Tx | PrismaService = this.prisma) {
    const d = await db.driverProfile.findUnique({
      where: { userId: id },
      include: {
        user: true,
        papers: true,
        files: true,
        vehicle: { include: { truckType: true } },
      },
    });
    const status = d ? STATUS[d.approval] : null;
    if (!d || !status || !d.submittedAt || d.user.deletedAt) throw apiError(404, 'NOT_FOUND');

    const files = new Map(d.files.map((f) => [fromFileKind(f.kind), f]));
    const paperRow = (p: PaperName) => d.papers.find((x) => x.paper === toPaperKind(p));
    const v = d.vehicle;
    const typed: Record<PaperName, { label: string; value: string }[]> = {
      'ghana-card': [
        { label: 'Name typed', value: d.fullName ?? '' },
        { label: 'Date of birth typed', value: longDate(d.dateOfBirth) },
      ],
      selfie: [],
      licence: [{ label: 'Name typed', value: d.fullName ?? '' }],
      roadworthy: [{ label: 'Plate typed', value: v?.plate ?? '' }],
      insurance: [],
      registration: [
        { label: 'Plate typed', value: v?.plate ?? '' },
        { label: 'Truck chosen', value: v?.truckType.name ?? '' },
      ],
    };

    const papers = await Promise.all(
      PAPERS.map(async (p) => {
        const info = PAPER_INFO[p];
        const row = paperRow(p);
        const photos = await Promise.all(
          info.parts
            .filter((k) => files.has(k))
            .map(async (k) => ({
              part: k,
              label: PART_NAMES[k],
              url: await this.storage.link(files.get(k)!.storageKey),
            })),
        );
        return {
          id: p,
          title: info.title,
          photoLabel: info.photoLabel,
          ...(photos[0] && { photoUrl: photos[0].url }),
          photos,
          sent: photos.length === info.parts.length,
          ...(info.hint && { hint: info.hint }),
          typed: [
            ...typed[p],
            ...(info.dated && row?.endsOn ? [{ label: 'Ends', value: longDate(row.endsOn) }] : []),
          ],
          ...(info.dated && { endsOn: isoDay(row?.endsOn ?? null) }),
          verdict: row?.verdict ?? 'unchecked',
        };
      }),
    );

    return {
      id: d.userId,
      name: d.fullName ?? '',
      phone: d.user.phone ?? '',
      city: d.city ?? '',
      sentAt: d.submittedAt.toISOString(),
      truck: {
        type: v?.truckType.name ?? '',
        ...(v?.truckType.art && { art: v.truckType.art }),
        plate: v?.plate ?? '',
      },
      papers,
      status,
    };
  }

  /** Takes the driver's row and checks nobody has decided yet. */
  private async open(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<{ approval: DriverApproval; full_name: string | null }[]>`
      SELECT d.approval, d.full_name FROM driver_profiles d JOIN users u ON u.id = d.user_id
      WHERE d.user_id = ${id}::uuid AND u.deleted_at IS NULL AND d.submitted_at IS NOT NULL
      FOR UPDATE OF d`;
    const row = rows[0];
    if (!row) throw apiError(404, 'NOT_FOUND');
    if (row.approval !== 'pending') {
      throw apiError(409, 'ALREADY_DECIDED', { status: STATUS[row.approval] });
    }
    return { name: row.full_name ?? undefined };
  }

  async verdict(
    staff: Staff,
    id: string,
    paper: PaperName,
    verdict: 'ok' | 'redo',
    endsOn: string | undefined,
    client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const { name } = await this.open(tx, id);
      const row = await tx.driverPaper.findUnique({
        where: { driverId_paper: { driverId: id, paper: toPaperKind(paper) } },
      });
      if (!row) throw apiError(404, 'NOT_FOUND');
      const info = PAPER_INFO[paper];
      if (endsOn && !info.dated) throw apiError(422, 'NO_END_DATE', { paper });
      let ends = row.endsOn;
      if (verdict === 'ok' && info.dated) {
        ends = endsOn ? day(endsOn) : row.endsOn;
        // The admin reads the end date from the photo when the driver did not type it.
        if (!ends) throw apiError(422, 'ENDS_ON_NEEDED', { paper });
        if (paperState(ends) === 'ended') throw apiError(422, 'PAPER_ENDED', { paper });
      }
      await tx.driverPaper.update({
        where: { driverId_paper: { driverId: id, paper: row.paper } },
        data: { verdict, endsOn: ends, checkedAt: new Date(), checkedById: staff.id },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'driver.paper_checked',
          category: 'vehicle',
          resource: { type: 'driver', id, name },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [
            {
              field: paper,
              label: info.title,
              before: VERDICT_WORDS[row.verdict],
              after: VERDICT_WORDS[verdict],
            },
            ...(info.dated && isoDay(ends) !== isoDay(row.endsOn)
              ? [
                  {
                    field: `${paper}.endsOn`,
                    label: 'Ends',
                    before: isoDay(row.endsOn),
                    after: isoDay(ends),
                  },
                ]
              : []),
          ],
          client,
          related: {
            driverId: id,
            staffId: staff.id,
            ...(row.vehicleId && { vehicleId: row.vehicleId }),
          },
        },
        tx,
      );
      return this.view(id, tx);
    });
  }

  async approve(staff: Staff, id: string, client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      const { name } = await this.open(tx, id);
      const papers = await tx.driverPaper.findMany({ where: { driverId: id } });
      const left = PAPERS.filter(
        (p) => papers.find((x) => x.paper === toPaperKind(p))?.verdict !== 'ok',
      ).length;
      if (left) throw apiError(409, 'PAPERS_LEFT', { left });
      const profile = await tx.driverProfile.update({
        where: { userId: id },
        data: { approval: 'approved', approvedAt: new Date(), approvedById: staff.id },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'driver.approved',
          category: 'vehicle',
          resource: { type: 'driver', id, name },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [
            {
              field: 'approval',
              label: 'Status',
              before: 'Waiting for approval',
              after: 'Approved',
            },
          ],
          client,
          related: {
            driverId: id,
            staffId: staff.id,
            ...(profile.vehicleId && { vehicleId: profile.vehicleId }),
          },
        },
        tx,
      );
      return this.view(id, tx);
    });
  }

  /** "Send back": the driver reads the message, fixes the papers marked for a new photo. */
  async sendBack(
    staff: Staff,
    id: string,
    reason: SendBackReason,
    messageRaw: string,
    client: ClientInfo,
  ) {
    const message = messageRaw.trim();
    if (!message) throw apiError(422, 'MESSAGE_NEEDED');
    return this.prisma.$transaction(async (tx) => {
      const { name } = await this.open(tx, id);
      const redo = await tx.driverPaper.findMany({ where: { driverId: id, verdict: 'redo' } });
      // The driver can only send photos again, so at least one must be asked for.
      if (!redo.length) throw apiError(409, 'NO_PAPER_MARKED');
      await tx.driverProfile.update({
        where: { userId: id },
        data: {
          approval: 'needs_fix',
          sentBackAt: new Date(),
          sentBackById: staff.id,
          sentBackReason: reason,
          sentBackMessage: message,
        },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'driver.sent_back',
          category: 'vehicle',
          resource: { type: 'driver', id, name },
          outcome: 'success',
          source: 'admin_dashboard',
          reason: message,
          changes: [
            {
              field: 'approval',
              label: 'Status',
              before: 'Waiting for approval',
              after: 'Sent back',
            },
            {
              field: 'papers',
              label: 'New photo asked',
              before: null,
              after: redo.map((p) => PAPER_INFO[fromPaperKind(p.paper)].title).join(', '),
            },
          ],
          client,
          related: { driverId: id, staffId: staff.id },
        },
        tx,
      );
      return this.view(id, tx);
    });
  }

  /** "Papers ending this week" (ATrucks): approved drivers, soonest first. */
  async papersEnding(days: number, limit: number) {
    const from = day(todayInGhana());
    const to = new Date(from.getTime() + (days - 1) * 86_400_000);
    const where = {
      endsOn: { gte: from, lte: to },
      driver: { approval: 'approved' as const, user: { deletedAt: null } },
    };
    const [rows, total] = await Promise.all([
      this.prisma.driverPaper.findMany({
        where,
        orderBy: [{ endsOn: 'asc' }, { driverId: 'asc' }],
        take: limit,
        include: { driver: { include: { vehicle: true } } },
      }),
      this.prisma.driverPaper.count({ where }),
    ]);
    return {
      total,
      rows: rows.map((p) => ({
        driverId: p.driverId,
        plate: p.driver.vehicle?.plate ?? '',
        driver: p.driver.fullName ?? '',
        paper: PAPER_INFO[fromPaperKind(p.paper)].title,
        endsOn: isoDay(p.endsOn)!,
        daysLeft: daysUntil(p.endsOn!),
      })),
    };
  }
}
