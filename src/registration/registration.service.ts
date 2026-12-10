import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { driverActor } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { Prisma, type DriverApproval } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import type { CheckedPhoto } from '../storage/photo.js';
import { StorageService } from '../storage/storage.service.js';
import {
  DATED_PAPERS,
  FILE_KINDS,
  fromFileKind,
  fromPaperKind,
  PAPER_INFO,
  paperOfFile,
  PAPERS,
  PART_NAMES,
  SEND_BACK_SHORT,
  toFileKind,
  toPaperKind,
  type FileKindName,
  type PaperName,
} from './papers.js';
import { plateKey, REGISTRATION_POLICIES, type RegistrationBody } from './registration.schemas.js';

type Tx = Prisma.TransactionClient;
type PaperDates = Partial<Record<'licence' | 'roadworthy' | 'insurance', string>>;

/** Photos per driver per hour: ten for a registration, with room for retakes. */
const UPLOADS_PER_HOUR = 60;

const CHECK_GROUPS: { label: string; papers: PaperName[] }[] = [
  { label: 'ID and licence', papers: ['ghana-card', 'selfie', 'licence'] },
  { label: 'Truck papers', papers: ['roadworthy', 'insurance', 'registration'] },
];

const day = (s: string) => new Date(`${s}T00:00:00Z`);

/**
 * Driver registration (DPersonal … DMoney, then DPending / DRejected; D-023, D-045). Photos
 * are sent one by one while registering; "Send for approval" then sends the form, which
 * needs all ten photos. After an admin sends it back, only the papers asked for can be
 * sent again, followed by "resend".
 */
@Injectable()
export class RegistrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly limits: RateLimitService,
  ) {}

  /** Holds the driver's row until the transaction ends, so decisions cannot cross. */
  private async lockDriver(tx: Tx, userId: string) {
    const rows = await tx.$queryRaw<{ approval: DriverApproval }[]>`
      SELECT approval FROM driver_profiles WHERE user_id = ${userId}::uuid FOR UPDATE`;
    if (!rows[0]) throw apiError(401, 'NOT_SIGNED_IN');
    return tx.driverProfile.findUniqueOrThrow({
      where: { userId },
      include: { papers: true },
    });
  }

  /**
   * Checked before the photo is read: the rate limit, and whether this photo may be sent
   * now (checked again under the lock when it is saved).
   */
  async beforeUpload(userId: string, kind: FileKindName) {
    const hit = await this.limits.hit(`upload:driver:${userId}`, UPLOADS_PER_HOUR, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_UPLOADS', { retryAfter: hit.retryAfterSec });
    await this.prisma.$transaction((tx) => this.mayUpload(tx, userId, kind));
  }

  async uploadPhoto(userId: string, kind: FileKindName, photo: CheckedPhoto, client: ClientInfo) {
    const ext = photo.type === 'image/png' ? 'png' : 'jpg';
    const key = `drivers/${userId}/${kind}/${randomUUID()}.${ext}`;
    await this.storage.put(key, photo.bytes, photo.type);

    let replaced: string | undefined;
    try {
      await this.prisma.$transaction(async (tx) => {
        const profile = await this.mayUpload(tx, userId, kind);
        const old = await tx.driverFile.findUnique({
          where: { driverId_kind: { driverId: userId, kind: toFileKind(kind) } },
        });
        replaced = old?.storageKey;
        const data = {
          storageKey: key,
          contentType: photo.type,
          sizeBytes: photo.bytes.byteLength,
          sha256: photo.sha256,
          createdAt: new Date(),
          vehicleId: PAPER_INFO[paperOfFile(kind)].vehicle ? profile.vehicleId : null,
        };
        await tx.driverFile.upsert({
          where: { driverId_kind: { driverId: userId, kind: toFileKind(kind) } },
          create: { driverId: userId, kind: toFileKind(kind), ...data },
          update: data,
        });
        await this.audit.write(
          {
            actor: driverActor(userId, profile.fullName),
            action: 'driver.document_sent',
            category: 'account',
            resource: { type: 'driver', id: userId, name: profile.fullName ?? undefined },
            outcome: 'success',
            source: 'driver_app',
            changes: [
              {
                field: kind,
                label: PART_NAMES[kind],
                before: old ? 'Sent' : null,
                after: old ? 'Sent again' : 'Sent',
                personal: true,
              },
            ],
            client,
            related: { driverId: userId, ...(data.vehicleId && { vehicleId: data.vehicleId }) },
          },
          tx,
        );
      });
    } catch (err) {
      await this.storage.removeQuietly([key]);
      throw err;
    }
    if (replaced) await this.storage.removeQuietly([replaced]);
    return {
      document: kind,
      state: 'sent' as const,
      sizeBytes: photo.bytes.byteLength,
      sha256: photo.sha256,
    };
  }

  /** While registering any photo can be sent; after a send-back, only those asked for. */
  private async mayUpload(tx: Tx, userId: string, kind: FileKindName) {
    const profile = await this.lockDriver(tx, userId);
    if (profile.approval === 'registering') return profile;
    if (profile.approval === 'needs_fix') {
      const paper = profile.papers.find((p) => p.paper === toPaperKind(paperOfFile(kind)));
      if (paper?.verdict === 'redo') return profile;
      throw apiError(409, 'NOT_ASKED', { paper: paperOfFile(kind) });
    }
    // After approval the licence, roadworthy and insurance are renewed through
    // PUT /drivers/me/renewals/:paper (D-047); the other papers go through support.
    throw apiError(409, 'PAPERS_LOCKED', { approval: profile.approval });
  }

  async submit(userId: string, body: RegistrationBody, client: ClientInfo) {
    const missingPolicies = REGISTRATION_POLICIES.filter(
      (p) => !body.agreed.some((a) => a.startsWith(`${p}@`)),
    );
    if (missingPolicies.length) {
      throw apiError(422, 'AGREEMENT_NEEDED', { policies: missingPolicies });
    }
    const type = await this.prisma.truckType.findUnique({ where: { id: body.truckTypeId } });
    if (!type || type.hidden) throw apiError(422, 'UNKNOWN_TRUCK_TYPE');

    try {
      await this.prisma.$transaction(async (tx) => {
        const profile = await this.lockDriver(tx, userId);
        if (profile.approval !== 'registering') {
          throw apiError(409, 'ALREADY_SENT', { approval: profile.approval });
        }
        const files = await tx.driverFile.findMany({ where: { driverId: userId } });
        const have = new Set(files.map((f) => fromFileKind(f.kind)));
        const missing = FILE_KINDS.filter((k) => !have.has(k));
        if (missing.length) throw apiError(422, 'PAPERS_MISSING', { documents: missing });

        const { personal, truck, journeys } = body;
        const taken = await tx.vehicle.findUnique({
          where: { activePlate: plateKey(truck.plate) },
        });
        if (taken) throw apiError(409, 'PLATE_TAKEN');
        const now = new Date();
        const vehicle = await tx.vehicle.create({
          data: {
            truckTypeId: type.id,
            plate: truck.plate,
            activePlate: plateKey(truck.plate),
            year: truck.year,
            colour: truck.colour,
            maxLoadKg: Math.round(truck.maxLoadTonnes * 1000),
            owner: truck.owner === 'me' ? 'driver' : 'other',
            ownerName: truck.owner === 'other' ? truck.ownerName : null,
            ownerPhone: truck.owner === 'other' ? truck.ownerPhone : null,
            maxDistanceKm: journeys.truck.maxDistanceKm,
            cargoTypes: journeys.truck.cargoTypes,
            restrictions: journeys.truck.restrictions,
          },
        });
        await tx.driverProfile.update({
          where: { userId },
          data: {
            fullName: personal.fullName,
            dateOfBirth: day(personal.dateOfBirth),
            city: personal.city,
            emergencyName: personal.emergencyName,
            emergencyPhone: personal.emergencyPhone,
            longTrips: journeys.driver.longTrips,
            approval: 'pending',
            submittedAt: now,
            vehicleId: vehicle.id,
          },
        });
        await tx.driverJourneyPrefs.upsert({
          where: { userId },
          create: { userId, ...this.prefs(body) },
          update: this.prefs(body),
        });
        await tx.driverFile.updateMany({
          where: {
            driverId: userId,
            kind: {
              in: PAPERS.filter((p) => PAPER_INFO[p].vehicle).flatMap((p) =>
                PAPER_INFO[p].parts.map(toFileKind),
              ),
            },
          },
          data: { vehicleId: vehicle.id },
        });
        await tx.driverPaper.deleteMany({ where: { driverId: userId } });
        await tx.driverPaper.createMany({
          data: PAPERS.map((p) => ({
            driverId: userId,
            paper: toPaperKind(p),
            vehicleId: PAPER_INFO[p].vehicle ? vehicle.id : null,
            endsOn: this.dateFor(p, body.papers),
          })),
        });
        await tx.policyAcceptance.createMany({
          data: body.agreed.map((a) => {
            const at = a.indexOf('@');
            return {
              userId,
              app: 'driver' as const,
              policyId: a.slice(0, at),
              version: a.slice(at + 1),
              ip: client.ip,
            };
          }),
          skipDuplicates: true,
        });
        await this.audit.write(
          {
            actor: driverActor(userId, personal.fullName),
            action: 'driver.registration_sent',
            category: 'account',
            resource: { type: 'driver', id: userId, name: personal.fullName },
            outcome: 'success',
            source: 'driver_app',
            changes: [
              { field: 'approval', label: 'Status', before: 'Registering', after: 'Waiting' },
              {
                field: 'truck',
                label: 'Truck',
                before: null,
                after: `${type.name}, ${truck.plate}`,
              },
              { field: 'agreed', label: 'Agreed', before: null, after: body.agreed.join(', ') },
            ],
            client,
            related: { driverId: userId, vehicleId: vehicle.id },
          },
          tx,
        );
      });
    } catch (err) {
      // Two drivers registering the same truck at the same moment: the plate is the only
      // unique value this can hit (the driver's own row is locked).
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw apiError(409, 'PLATE_TAKEN');
      }
      throw err;
    }
    return { approval: 'pending' as const };
  }

  private prefs(body: RegistrationBody) {
    const d = body.journeys.driver;
    return {
      maxDistanceKm: d.maxDistanceKm,
      maxHours: d.maxHours,
      journeyTypes: d.journeyTypes,
      regions: d.regions,
      routes: d.routes,
    };
  }

  private dateFor(paper: PaperName, dates: PaperDates): Date | null {
    const typed = (DATED_PAPERS as readonly string[]).includes(paper)
      ? dates[paper as keyof PaperDates]
      : undefined;
    return typed ? day(typed) : null;
  }

  async status(userId: string) {
    const profile = await this.prisma.driverProfile.findUnique({
      where: { userId },
      include: { papers: true, files: { select: { kind: true } } },
    });
    if (!profile) throw apiError(401, 'NOT_SIGNED_IN');
    const verdict = (p: PaperName) =>
      profile.papers.find((x) => x.paper === toPaperKind(p))?.verdict ?? 'unchecked';
    const approved = profile.approval === 'approved';
    const fixes =
      profile.approval === 'needs_fix'
        ? PAPERS.filter((p) => verdict(p) === 'redo').map((p) => ({
            paper: p,
            document: PAPER_INFO[p].parts[0],
            documents: PAPER_INFO[p].parts,
            title: PAPER_INFO[p].title,
            reason: profile.sentBackMessage ?? '',
            short: profile.sentBackReason ? SEND_BACK_SHORT[profile.sentBackReason] : '',
          }))
        : [];
    return {
      approval: profile.approval,
      ...(profile.fullName && { firstName: profile.fullName.split(' ')[0] }),
      checks: [
        { label: 'Phone number', state: 'done' as const },
        ...CHECK_GROUPS.map((g) => ({
          label: g.label,
          state: approved
            ? ('done' as const)
            : g.papers.some((p) => verdict(p) === 'redo')
              ? ('fix' as const)
              : g.papers.every((p) => verdict(p) === 'ok')
                ? ('done' as const)
                : ('checking' as const),
        })),
      ],
      ...(fixes[0] && { fix: fixes[0] }),
      fixes,
      /** Photos the server already has, so registration can continue on another day. */
      documents: profile.files.map((f) => fromFileKind(f.kind)),
    };
  }

  /** The driver has seen "You are approved" (DApproved); the driving app opens from now on. */
  async welcomed(userId: string) {
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId } });
    if (!profile) throw apiError(401, 'NOT_SIGNED_IN');
    if (profile.approval !== 'approved') throw apiError(409, 'NOT_APPROVED');
    if (!profile.welcomedAt) {
      await this.prisma.driverProfile.update({
        where: { userId },
        data: { welcomedAt: new Date() },
      });
    }
    return { ok: true as const };
  }

  /** "Send again" after fixing what the admin asked for (DRejected). */
  async resend(userId: string, dates: PaperDates, client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const profile = await this.lockDriver(tx, userId);
      if (profile.approval !== 'needs_fix' || !profile.sentBackAt) {
        throw apiError(409, 'NOT_SENT_BACK', { approval: profile.approval });
      }
      const redo = profile.papers.filter((p) => p.verdict === 'redo');
      const files = await tx.driverFile.findMany({ where: { driverId: userId } });
      const fresh = new Set(
        files.filter((f) => f.createdAt > profile.sentBackAt!).map((f) => fromFileKind(f.kind)),
      );
      // Each paper asked for needs at least one new photo (the Ghana Card's front or back,
      // the registration or a truck photo); the rest of the paper can stay.
      const missing = redo
        .map((p) => PAPER_INFO[fromPaperKind(p.paper)].parts)
        .filter((parts) => !parts.some((k) => fresh.has(k)))
        .map((parts) => parts[0]);
      if (missing.length) throw apiError(422, 'PAPERS_MISSING', { documents: missing });

      for (const p of redo) {
        const name = fromPaperKind(p.paper);
        await tx.driverPaper.update({
          where: { driverId_paper: { driverId: userId, paper: p.paper } },
          // A new photo needs a new check, and its end date is read again.
          data: {
            verdict: 'unchecked',
            checkedAt: null,
            checkedById: null,
            endsOn: this.dateFor(name, dates),
          },
        });
      }
      // Keeps the first "sent" time, so it is checked before newer drivers.
      await tx.driverProfile.update({
        where: { userId },
        data: {
          approval: 'pending',
          sentBackAt: null,
          sentBackById: null,
          sentBackReason: null,
          sentBackMessage: null,
        },
      });
      await this.audit.write(
        {
          actor: driverActor(userId, profile.fullName),
          action: 'driver.registration_resent',
          category: 'account',
          resource: { type: 'driver', id: userId, name: profile.fullName ?? undefined },
          outcome: 'success',
          source: 'driver_app',
          changes: [
            { field: 'approval', label: 'Status', before: 'Sent back', after: 'Waiting' },
            {
              field: 'papers',
              label: 'Papers sent again',
              before: null,
              after: redo.map((p) => PAPER_INFO[fromPaperKind(p.paper)].title).join(', '),
            },
          ],
          client,
          related: { driverId: userId },
        },
        tx,
      );
    });
    return { approval: 'pending' as const };
  }
}
