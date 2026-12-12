import { Injectable } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService, type AuditChange } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, PricingRules, Staff } from '../generated/prisma/client.js';
import { toCedis, toPesewas } from './money.js';
import { BIG_CHANGE, type PricingBody, type PricingRulesBody } from './pricing.schemas.js';

type Db = PrismaService | Prisma.TransactionClient;

/** The rules in the API's units (cedis, percent, times). */
export function rulesOf(r: PricingRules): PricingRulesBody {
  return {
    feePct: r.feeBasisPoints / 100,
    freeLoadingMin: r.freeLoadingMin,
    waitingPerMin: toCedis(r.waitingPerMinP),
    helperEach: toCedis(r.helperEachP),
    lateCancel: toCedis(r.lateCancelP),
    busyMax: r.busyMaxHundredths / 100,
  };
}

/** "Changed our fee from 15% to 16%" */
const RULE_WORDS: Record<keyof PricingRulesBody, [string, (v: number) => string]> = {
  feePct: ['Our fee', (v) => `${v}%`],
  freeLoadingMin: ['Free loading', (v) => `${v} minutes`],
  waitingPerMin: ['Waiting', (v) => `GH₵ ${v} per minute`],
  helperEach: ['Helper price', (v) => `GH₵ ${v}`],
  lateCancel: ['Late cancel charge', (v) => `GH₵ ${v}`],
  busyMax: ['Highest busy-time price', (v) => `${v} times`],
};

/** Truck prices in the audit record (the label already says "per km"). */
const cedis = (v: number | null) => `GH₵ ${v}`;

const jump = (from: number, to: number) => Math.abs(to - from) / from > BIG_CHANGE;

/**
 * Prices (APricing, WAdmin; D-033, D-049). New quotes and bookings use the saved prices at
 * once; a booking keeps the prices it was made with.
 */
@Injectable()
export class PricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async view(db: Db = this.prisma) {
    // One query at a time: `db` may be a transaction, which runs one query at once.
    const rules = await db.pricingRules.findUniqueOrThrow({
      where: { id: 1 },
      include: { updatedBy: true },
    });
    const types = await db.truckType.findMany({
      orderBy: { sortOrder: 'asc' },
      include: { price: true },
    });
    return {
      rules: rulesOf(rules),
      trucks: types.map((t) => ({
        typeId: t.id,
        name: t.name,
        base: t.price ? toCedis(t.price.baseP) : null,
        perKm: t.price ? toCedis(t.price.perKmP) : null,
        hidden: t.hidden,
      })),
      updatedAt: rules.updatedAt.toISOString(),
      updatedBy:
        rules.updatedBy?.fullName ?? (rules.updatedById ? 'A former team member' : 'TON X'),
    };
  }

  /** The rules and the price of every type customers can book now, in pesewas. */
  async forQuotes() {
    const [rules, types] = await Promise.all([
      this.prisma.pricingRules.findUniqueOrThrow({ where: { id: 1 } }),
      this.prisma.truckType.findMany({
        where: { hidden: false, price: { isNot: null } },
        orderBy: { sortOrder: 'asc' },
        include: { price: true },
      }),
    ]);
    return {
      rules,
      types: types.map((t) => ({ id: t.id, baseP: t.price!.baseP, perKmP: t.price!.perKmP })),
    };
  }

  async save(staff: Staff, body: PricingBody, client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      // One save at a time; the row's time says whether someone saved since the page loaded.
      await tx.$queryRaw`SELECT id FROM pricing_rules WHERE id = 1 FOR UPDATE`;
      const before = await this.view(tx);
      const by = before.updatedBy;
      if (Date.parse(body.basedOn) !== Date.parse(before.updatedAt)) {
        throw apiError(409, 'CHANGED_SINCE', { by });
      }

      const types = new Map(before.trucks.map((t) => [t.typeId, t]));
      for (const t of body.trucks) {
        const type = types.get(t.typeId);
        if (!type) throw apiError(422, 'INVALID', { field: t.typeId });
        // Half a price is not a price; a type customers can book must have both.
        if ((t.base === null) !== (t.perKm === null)) {
          throw apiError(422, 'INVALID', { field: t.typeId });
        }
        if (t.base === null && !type.hidden) throw apiError(422, 'INVALID', { field: t.typeId });
      }

      const changes: AuditChange[] = [];
      let big = false;
      for (const key of Object.keys(RULE_WORDS) as (keyof PricingRulesBody)[]) {
        const was = before.rules[key];
        const now = body.rules[key];
        if (was === now) continue;
        if (key === 'feePct') big = true; // it changes every driver's income
        const [label, unit] = RULE_WORDS[key];
        changes.push({ field: key, label, before: unit(was), after: unit(now) });
      }
      const priced = body.trucks.filter((t) => t.base !== null && t.perKm !== null);
      for (const t of priced) {
        const type = types.get(t.typeId)!;
        if (type.base === null || type.perKm === null) {
          changes.push(
            {
              field: `${t.typeId}.base`,
              label: `${type.name} base fare`,
              before: null,
              after: cedis(t.base),
            },
            {
              field: `${t.typeId}.perKm`,
              label: `${type.name} price per km`,
              before: null,
              after: cedis(t.perKm),
            },
          );
          continue;
        }
        if (t.base !== type.base) {
          big ||= jump(type.base, t.base!);
          changes.push({
            field: `${t.typeId}.base`,
            label: `${type.name} base fare`,
            before: cedis(type.base),
            after: cedis(t.base),
          });
        }
        if (t.perKm !== type.perKm) {
          big ||= jump(type.perKm, t.perKm!);
          changes.push({
            field: `${t.typeId}.perKm`,
            label: `${type.name} price per km`,
            before: cedis(type.perKm),
            after: cedis(t.perKm),
          });
        }
      }
      if (big && !body.confirmBig) throw apiError(409, 'BIG_CHANGE');
      if (!changes.length) return before;

      const r = body.rules;
      await tx.pricingRules.update({
        where: { id: 1 },
        data: {
          feeBasisPoints: Math.round(r.feePct * 100),
          freeLoadingMin: r.freeLoadingMin,
          waitingPerMinP: toPesewas(r.waitingPerMin),
          helperEachP: toPesewas(r.helperEach),
          lateCancelP: toPesewas(r.lateCancel),
          busyMaxHundredths: Math.round(r.busyMax * 100),
          updatedAt: new Date(),
          updatedById: staff.id,
        },
      });
      for (const t of priced) {
        const data = {
          baseP: toPesewas(t.base!),
          perKmP: toPesewas(t.perKm!),
          updatedAt: new Date(),
        };
        await tx.truckPrice.upsert({
          where: { truckTypeId: t.typeId },
          create: { truckTypeId: t.typeId, ...data },
          update: data,
        });
      }
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'pricing.changed',
          category: 'administration',
          resource: { type: 'pricing', id: 'prices', name: 'Prices' },
          outcome: 'success',
          source: 'admin_dashboard',
          ...(big && { reason: 'Big change, confirmed on the warning' }),
          changes,
          client,
          related: { staffId: staff.id },
        },
        tx,
      );
      return this.view(tx);
    });
  }
}
