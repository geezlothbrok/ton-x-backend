import { Injectable } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService, type AuditChange } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { Prisma, type Staff, type TruckType } from '../generated/prisma/client.js';
import type { TruckTypeBody, TruckTypePatch } from './truck-types.schemas.js';

/** ATrucks / ATruckType view. */
const adminView = (t: TruckType) => ({
  id: t.id,
  name: t.name,
  category: t.category,
  canCarry: t.canCarry,
  goodFor: t.goodFor,
  licenceClass: t.licenceClass,
  ...(t.art && { art: t.art }),
  hidden: t.hidden,
});

/** What the apps show (DVehicleType); the licence note is for admins only. */
const appView = (t: TruckType) => ({
  id: t.id,
  name: t.name,
  category: t.category,
  image: t.art,
  canCarry: t.canCarry,
  ...(t.maxKg !== null && { maxTonnes: t.maxKg / 1000 }),
});

const LABELS: Record<keyof Omit<TruckTypeBody, 'id'>, string> = {
  name: 'Name',
  category: 'Group',
  canCarry: 'Can carry',
  goodFor: 'Good for',
  licenceClass: 'Licence class needed',
};

const nameKey = (name: string) => name.trim().toLowerCase();

/** Truck types (D-030): every change is in the audit log. */
@Injectable()
export class TruckTypesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async forApps() {
    const types = await this.prisma.truckType.findMany({
      where: { hidden: false },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return types.map(appView);
  }

  async list() {
    const types = await this.prisma.truckType.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return types.map(adminView);
  }

  async get(id: string) {
    const t = await this.prisma.truckType.findUnique({ where: { id } });
    if (!t) throw apiError(404, 'NOT_FOUND');
    return adminView(t);
  }

  /** A new type starts hidden: customers cannot choose it until it has prices (D-030). */
  async create(staff: Staff, body: TruckTypeBody, client: ClientInfo) {
    return this.named(async () =>
      this.prisma.$transaction(async (tx) => {
        const last = await tx.truckType.aggregate({ _max: { sortOrder: true } });
        const t = await tx.truckType.create({
          data: {
            ...body,
            nameKey: nameKey(body.name),
            hidden: true,
            sortOrder: (last._max.sortOrder ?? 0) + 1,
          },
        });
        await this.audit.write(
          {
            actor: staffActor(staff),
            action: 'truck_type.created',
            category: 'vehicle',
            resource: { type: 'truck_type', id: t.id, name: t.name },
            outcome: 'success',
            source: 'admin_dashboard',
            changes: (Object.keys(LABELS) as (keyof typeof LABELS)[]).map((k) => ({
              field: k,
              label: LABELS[k],
              before: null,
              after: body[k] || null,
            })),
            client,
            related: { staffId: staff.id },
          },
          tx,
        );
        return adminView(t);
      }),
    );
  }

  async update(staff: Staff, id: string, patch: TruckTypePatch, client: ClientInfo) {
    return this.named(async () =>
      this.prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM truck_types WHERE id = ${id}::uuid FOR UPDATE`;
        if (!rows.length) throw apiError(404, 'NOT_FOUND');
        const before = await tx.truckType.findUniqueOrThrow({ where: { id } });
        // Showing a type will also need its prices once pricing exists (Phase 4, NO_PRICE).
        const t = await tx.truckType.update({
          where: { id },
          data: { ...patch, ...(patch.name !== undefined && { nameKey: nameKey(patch.name) }) },
        });
        const changes: AuditChange[] = (Object.keys(LABELS) as (keyof typeof LABELS)[])
          .filter((k) => patch[k] !== undefined && patch[k] !== before[k])
          .map((k) => ({
            field: k,
            label: LABELS[k],
            before: before[k] || null,
            after: t[k] || null,
          }));
        const hiddenChanged = patch.hidden !== undefined && patch.hidden !== before.hidden;
        if (hiddenChanged) {
          changes.push({
            field: 'hidden',
            label: 'In the app',
            before: before.hidden ? 'Hidden' : 'Shown',
            after: t.hidden ? 'Hidden' : 'Shown',
          });
        }
        if (changes.length) {
          await this.audit.write(
            {
              actor: staffActor(staff),
              action:
                hiddenChanged && changes.length === 1
                  ? t.hidden
                    ? 'truck_type.hidden'
                    : 'truck_type.shown'
                  : 'truck_type.changed',
              category: 'vehicle',
              resource: { type: 'truck_type', id, name: t.name },
              outcome: 'success',
              source: 'admin_dashboard',
              changes,
              client,
              related: { staffId: staff.id },
            },
            tx,
          );
        }
        return adminView(t);
      }),
    );
  }

  private async named<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw apiError(409, 'NAME_TAKEN');
      }
      throw err;
    }
  }
}
