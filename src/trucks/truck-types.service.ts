import { Injectable } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService, type AuditChange } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { Prisma, type Staff, type TruckType } from '../generated/prisma/client.js';
import { toCedis } from '../pricing/money.js';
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

/** The four groups as the customer app shows them (CHome tiles, CTrucks* chips). */
export const CATEGORIES = [
  {
    id: 'light',
    name: 'Light trucks',
    shortName: 'Light',
    homeImage: 'light-abossey-okai-macho',
    listImage: 'light-kia-bongo',
  },
  {
    id: 'cargo',
    name: 'Cargo trucks',
    shortName: 'Cargo',
    homeImage: 'cargo-covered-truck',
    listImage: 'cargo-rhino',
  },
  {
    id: 'towing',
    name: 'Towing',
    shortName: 'Towing',
    homeImage: 'towing-flatbed-tow-truck',
    listImage: 'towing-flatbed-tow-truck',
  },
  {
    id: 'container',
    name: 'Containers',
    shortName: 'Containers',
    homeImage: 'container-container-20ft',
    listImage: 'container-container-20ft',
  },
] as const;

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

  /**
   * The customer app's truck list (CHome, CTrucks*): types shown in the apps that have a
   * price, grouped by the four categories, with the helper price (D-049).
   */
  async catalog() {
    const [types, rules] = await Promise.all([
      this.prisma.truckType.findMany({
        where: { hidden: false, price: { isNot: null } },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        include: { price: true },
      }),
      this.prisma.pricingRules.findUniqueOrThrow({ where: { id: 1 } }),
    ]);
    const categories = CATEGORIES.flatMap((c) => {
      const mine = types.filter((t) => t.category === c.id);
      if (!mine.length) return [];
      const preferred = mine.find((t) => t.art === c.listImage) ?? mine[0];
      return [{ ...c, defaultTruckTypeId: preferred.id }];
    });
    return {
      categories,
      truckTypes: types.map((t) => ({
        id: t.id,
        categoryId: t.category,
        name: t.name,
        capacity: t.canCarry,
        goodFor: t.goodFor,
        image: t.art ?? CATEGORIES.find((c) => c.id === t.category)!.listImage,
        ...(t.maxKg !== null && { maxTonnes: t.maxKg / 1000 }),
        baseFare: toCedis(t.price!.baseP),
        perKm: toCedis(t.price!.perKmP),
      })),
      helperEach: toCedis(rules.helperEachP),
      freeLoadingMin: rules.freeLoadingMin,
      waitingPerMin: toCedis(rules.waitingPerMinP),
    };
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
        // Customers cannot book a type without a price (D-033, D-049).
        if (patch.hidden === false && before.hidden) {
          const price = await tx.truckPrice.findUnique({ where: { truckTypeId: id } });
          if (!price) throw apiError(409, 'NO_PRICE');
        }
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
