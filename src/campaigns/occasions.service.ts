import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Occasion, OccasionDate, Prisma, Staff } from '../generated/prisma/client.js';
import {
  needsConfirming,
  occurrencesIn,
  ymd,
  type DateRule,
  type Occurrence,
} from './occasion-dates.js';
import { OCCASION_CATALOGUE } from './occasions.catalogue.js';
import type {
  calendarView,
  OccasionBody,
  OccasionDateBody,
  occasionView,
  occurrenceView,
} from './campaigns.schemas.js';

type Db = PrismaService | Prisma.TransactionClient;

const CATEGORY_WORDS: Record<Occasion['category'], string> = {
  national_holiday: 'National public holiday',
  religious: 'Religious occasion',
  traditional_festival: 'Traditional festival',
  international: 'International occasion',
  marketing: 'Marketing occasion',
  tonx_event: 'TON X special event',
};

export const ruleOf = (o: Occasion): DateRule => ({
  kind: o.ruleKind,
  month: o.ruleMonth,
  day: o.ruleDay,
  offsetDays: o.ruleOffsetDays,
  weekday: o.ruleWeekday,
  nth: o.ruleNth,
  islamicMonth: o.ruleIslamicMonth,
  endMonth: o.ruleEndMonth,
  lengthDays: o.ruleLengthDays,
  usual: o.ruleUsual,
});

const ruleColumns = (r: DateRule) => ({
  ruleKind: r.kind,
  ruleMonth: r.month ?? null,
  ruleDay: r.day ?? null,
  ruleOffsetDays: r.offsetDays ?? null,
  ruleWeekday: r.weekday ?? null,
  ruleNth: r.nth ?? null,
  ruleIslamicMonth: r.islamicMonth ?? null,
  ruleEndMonth: r.endMonth ?? null,
  ruleLengthDays: r.lengthDays ?? 1,
  ruleUsual: r.usual ?? false,
});

/** What is missing from a rule for it to give a day (null when it is complete). */
function ruleProblem(r: DateRule): string | null {
  if (r.kind === 'fixed' && (!r.month || !r.day)) return 'rule.day';
  if (r.kind === 'nth_weekday' && (!r.month || r.weekday == null || !r.nth)) return 'rule.weekday';
  if (r.kind === 'islamic' && (!r.islamicMonth || !r.day)) return 'rule.islamicMonth';
  if (r.kind === 'months' && !r.month) return 'rule.month';
  return null;
}

/**
 * The occasions calendar (Spec §24 B–C, D-062): Ghana's holidays, religious occasions and
 * festivals, plus staff's own. Days are worked out from each occasion's rule; staff confirm
 * the uncertain ones (Islamic dates, festivals announced each year) before a campaign is
 * scheduled on them.
 */
@Injectable()
export class OccasionsService implements OnModuleInit {
  private readonly logger = new Logger('Occasions');

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The catalogue is added at start-up (only missing entries; staff edits are kept). */
  async onModuleInit() {
    await this.seed().catch((e: Error) =>
      this.logger.warn(`Could not add the occasions catalogue: ${e.message}`),
    );
  }

  /** Adds catalogue occasions that are missing (never changes ones staff edited). */
  async seed(db: Db = this.prisma) {
    const { count } = await db.occasion.createMany({
      data: OCCASION_CATALOGUE.map((c) => ({
        key: c.key,
        name: c.name,
        category: c.category,
        publicHoliday: c.publicHoliday,
        community: c.community ?? '',
        region: c.region ?? '',
        source: c.source,
        ...ruleColumns(c.rule),
      })),
      skipDuplicates: true,
    });
    return count;
  }

  async calendar(year: number): Promise<z.infer<typeof calendarView>> {
    const occasions = await this.prisma.occasion.findMany({
      orderBy: { name: 'asc' },
      include: {
        dates: { where: { year }, include: { confirmedBy: { select: { fullName: true } } } },
      },
    });
    const dates = occasions
      .filter((o) => !o.archivedAt)
      .flatMap((o) => this.daysOf(o, year))
      .sort((a, b) => a.startsOn.localeCompare(b.startsOn) || a.name.localeCompare(b.name));
    return { year, occasions: occasions.map(viewOf), dates };
  }

  /** The days an occasion falls on in a year: the stored ones if any, else the rule's. */
  daysOf(
    o: Occasion & { dates: (OccasionDate & { confirmedBy: { fullName: string } | null })[] },
    year: number,
  ): z.infer<typeof occurrenceView>[] {
    const base = {
      occasionId: o.id,
      name: o.name,
      category: o.category,
      publicHoliday: o.publicHoliday,
      region: o.region,
    };
    const stored = o.dates.filter((d) => d.year === year);
    if (stored.length)
      return stored.map((d) => ({
        ...base,
        startsOn: ymd(d.startsOn),
        endsOn: ymd(d.endsOn),
        ...(d.observedOn && { observedOn: ymd(d.observedOn) }),
        confidence: 'confirmed' as const,
        confirmedBy: d.confirmedBy?.fullName ?? 'A former team member',
      }));
    return occurrencesIn(ruleOf(o), year, { publicHoliday: o.publicHoliday }).map(
      (x: Occurrence) => ({ ...base, ...x }),
    );
  }

  /**
   * Whether a campaign may be scheduled for this occasion on this day: the day must be
   * confirmed (fixed in law, or confirmed by staff). Answers the problem code, or null.
   */
  async dayProblem(db: Db, occasionId: string, on: string): Promise<string | null> {
    const year = Number(on.slice(0, 4));
    const o = await db.occasion.findUnique({
      where: { id: occasionId },
      include: { dates: { where: { year }, include: { confirmedBy: true } } },
    });
    if (!o || o.archivedAt) return 'OCCASION_UNKNOWN';
    const day = this.daysOf(o, year).find((d) => d.startsOn <= on && on <= d.endsOn);
    if (!day) return 'OCCASION_NOT_ON_DAY';
    return day.confidence === 'confirmed' ? null : 'OCCASION_UNCONFIRMED';
  }

  async create(me: Staff, body: OccasionBody, client: ClientInfo) {
    const problem = ruleProblem(body.rule);
    if (problem) throw apiError(422, 'INVALID', { field: problem });
    return this.prisma.$transaction(async (tx) => {
      const o = await tx.occasion.create({
        data: {
          name: body.name,
          category: body.category,
          publicHoliday: body.publicHoliday,
          community: body.community,
          region: body.region,
          source: body.source,
          notes: body.notes,
          createdById: me.id,
          ...ruleColumns(body.rule),
        },
      });
      await this.audit.write(
        {
          actor: staffActor(me),
          action: 'occasion.created',
          category: 'administration',
          resource: { type: 'occasion', id: o.id, name: o.name },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [
            { field: 'category', label: 'Kind', before: null, after: CATEGORY_WORDS[o.category] },
          ],
          client,
          related: { staffId: me.id },
        },
        tx,
      );
      return viewOf(o);
    });
  }

  async update(me: Staff, id: string, body: OccasionBody, client: ClientInfo) {
    const problem = ruleProblem(body.rule);
    if (problem) throw apiError(422, 'INVALID', { field: problem });
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.occasion.findUnique({ where: { id } });
      if (!before) throw apiError(404, 'NOT_FOUND');
      const after = await tx.occasion.update({
        where: { id },
        data: {
          name: body.name,
          category: body.category,
          publicHoliday: body.publicHoliday,
          community: body.community,
          region: body.region,
          source: body.source,
          notes: body.notes,
          ...ruleColumns(body.rule),
        },
      });
      const changes = [
        ['name', 'Name', before.name, after.name],
        ['category', 'Kind', CATEGORY_WORDS[before.category], CATEGORY_WORDS[after.category]],
        ['region', 'Region', before.region, after.region],
        ['rule', 'Date rule', JSON.stringify(ruleOf(before)), JSON.stringify(ruleOf(after))],
      ]
        .filter(([, , b, a]) => b !== a)
        .map(([field, label, b, a]) => ({ field: field, label: label, before: b, after: a }));
      await this.audit.write(
        {
          actor: staffActor(me),
          action: 'occasion.changed',
          category: 'administration',
          resource: { type: 'occasion', id, name: after.name },
          outcome: 'success',
          source: 'admin_dashboard',
          changes,
          client,
          related: { staffId: me.id },
        },
        tx,
      );
      return viewOf(after);
    });
  }

  /** Confirms or enters the day for a year (replacing the worked-out day for that year). */
  async confirmDay(me: Staff, id: string, body: OccasionDateBody, client: ClientInfo) {
    const endsOn = body.endsOn ?? body.startsOn;
    if (endsOn < body.startsOn) throw apiError(422, 'INVALID', { field: 'endsOn' });
    const year = Number(body.startsOn.slice(0, 4));
    return this.prisma.$transaction(async (tx) => {
      const o = await tx.occasion.findUnique({ where: { id } });
      if (!o) throw apiError(404, 'NOT_FOUND');
      // One stored day per year, unless the rule can fall twice (Islamic dates).
      if (o.ruleKind !== 'islamic')
        await tx.occasionDate.deleteMany({ where: { occasionId: id, year } });
      await tx.occasionDate.upsert({
        where: { occasionId_startsOn: { occasionId: id, startsOn: new Date(body.startsOn) } },
        create: {
          occasionId: id,
          year,
          startsOn: new Date(body.startsOn),
          endsOn: new Date(endsOn),
          observedOn: body.observedOn ? new Date(body.observedOn) : null,
          note: body.note,
          confirmedById: me.id,
        },
        update: {
          endsOn: new Date(endsOn),
          observedOn: body.observedOn ? new Date(body.observedOn) : null,
          note: body.note,
          confirmedById: me.id,
          confirmedAt: new Date(),
        },
      });
      await this.audit.write(
        {
          actor: staffActor(me),
          action: 'occasion.day_confirmed',
          category: 'administration',
          resource: { type: 'occasion', id, name: o.name },
          outcome: 'success',
          source: 'admin_dashboard',
          ...(body.note && { reason: body.note }),
          changes: [
            {
              field: 'day',
              label: `Day in ${year}`,
              before: null,
              after: body.startsOn === endsOn ? body.startsOn : `${body.startsOn} to ${endsOn}`,
            },
          ],
          client,
          related: { staffId: me.id },
        },
        tx,
      );
      return { ok: true as const };
    });
  }

  async archive(me: Staff, id: string, archived: boolean, client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      const o = await tx.occasion.findUnique({ where: { id } });
      if (!o) throw apiError(404, 'NOT_FOUND');
      const after = await tx.occasion.update({
        where: { id },
        data: { archivedAt: archived ? (o.archivedAt ?? new Date()) : null },
      });
      await this.audit.write(
        {
          actor: staffActor(me),
          action: archived ? 'occasion.hidden' : 'occasion.shown',
          category: 'administration',
          resource: { type: 'occasion', id, name: o.name },
          outcome: 'success',
          source: 'admin_dashboard',
          client,
          related: { staffId: me.id },
        },
        tx,
      );
      return viewOf(after);
    });
  }
}

function viewOf(o: Occasion): z.infer<typeof occasionView> {
  const rule = ruleOf(o);
  return {
    id: o.id,
    key: o.key,
    name: o.name,
    category: o.category,
    publicHoliday: o.publicHoliday,
    community: o.community,
    region: o.region,
    source: o.source,
    notes: o.notes,
    rule,
    needsConfirming: needsConfirming(rule),
    archived: !!o.archivedAt,
  };
}
