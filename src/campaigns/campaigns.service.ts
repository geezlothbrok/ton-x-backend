import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Campaign, Prisma, Promo, Staff } from '../generated/prisma/client.js';
import { toCedis } from '../pricing/money.js';
import { promoGives, promoStatus } from '../promos/promos.service.js';
import { countAudience, type AudienceSpec } from './audience.js';
import {
  APPROVAL_WORDS,
  appOf,
  approvalReasons,
  canDo,
  openedFigure,
  windowProblem,
  type ApprovalReason,
  type CampaignAction,
} from './campaign.rules.js';
import type {
  AudienceBody,
  CampaignBody,
  campaignView,
  countView,
  resultsView,
} from './campaigns.schemas.js';
import { OccasionsService } from './occasions.service.js';

type Db = PrismaService | Prisma.TransactionClient;

const AUDIENCE_WORDS: Record<Campaign['audience'], string> = {
  all_customers: 'All customers',
  all_drivers: 'All drivers',
  drivers_online: 'Drivers online',
  selected_customers: 'Chosen customers',
  selected_drivers: 'Chosen drivers',
  customers_with_trips: 'Customers with a finished trip',
  customers_lapsed: 'Customers who have not booked lately',
};
const CHANNEL_WORDS = { app: 'App alert', sms: 'Text message', both: 'App alert and text' };
const STATUS_WORDS: Record<Campaign['status'], string> = {
  draft: 'Draft',
  awaiting_approval: 'Waiting for approval',
  scheduled: 'Scheduled',
  sending: 'Sending',
  paused: 'Paused',
  done: 'Finished',
  cancelled: 'Cancelled',
};

const INCLUDE = {
  occasion: { select: { id: true, name: true } },
  promo: true,
  createdBy: { select: { fullName: true } },
  approvedBy: { select: { fullName: true } },
  picks: { select: { userId: true } },
} satisfies Prisma.CampaignInclude;
type Full = Prisma.CampaignGetPayload<{ include: typeof INCLUDE }>;

export const specOf = (c: Campaign): AudienceSpec => ({
  audience: c.audience,
  channel: c.channel,
  lapsedDays: c.lapsedDays,
  regions: c.regions,
  truckCategories: c.truckCategories,
  campaignId: c.id,
});

/** "Customers who have not booked lately · 60 days · Greater Accra · Cargo". */
export function audienceLabel(
  c: Pick<Campaign, 'audience' | 'lapsedDays' | 'regions' | 'truckCategories'>,
) {
  const parts = [AUDIENCE_WORDS[c.audience]];
  if (c.audience === 'customers_lapsed') parts.push(`${c.lapsedDays ?? 60} days`);
  if (c.regions.length) parts.push(c.regions.join(', '));
  if (c.truckCategories.length)
    parts.push(c.truckCategories.map((t) => t[0].toUpperCase() + t.slice(1)).join(', '));
  return parts.join(' · ');
}

/**
 * Campaigns (Spec §24 D–L, D-062): a message, a promo code or both, for an audience, in a
 * time window. Staff write a draft, count who it reaches (on the server, from the people's
 * own switches), and schedule it; large ones, ones to everyone and big discounts wait for a
 * second person's approval. CampaignRunner sends them.
 */
@Injectable()
export class CampaignsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly occasions: OccasionsService,
  ) {}

  async count(body: AudienceBody): Promise<z.infer<typeof countView>> {
    this.checkAudience(body);
    return countAudience(this.prisma, { ...body, picks: body.picks });
  }

  async list(): Promise<z.infer<typeof campaignView>[]> {
    const rows = await this.prisma.campaign.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: INCLUDE,
    });
    return this.views(rows);
  }

  async one(id: string) {
    const c = await this.prisma.campaign.findUnique({ where: { id }, include: INCLUDE });
    if (!c) throw apiError(404, 'NOT_FOUND');
    return (await this.views([c]))[0];
  }

  async create(me: Staff, body: CampaignBody, client: ClientInfo) {
    this.checkAudience(body);
    const promo = await this.promoFor(this.prisma, body);
    const c = await this.prisma.$transaction(async (tx) => {
      const created = await tx.campaign.create({
        data: { ...this.columns(body, promo), createdById: me.id },
      });
      await this.savePicks(tx, created.id, body);
      await this.tiePromo(tx, created.id, promo, body.promoForRecipientsOnly);
      await this.audit.write(
        {
          actor: staffActor(me),
          action: 'campaign.created',
          category: 'administration',
          resource: { type: 'campaign', id: created.id, name: created.name },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [
            { field: 'audience', label: 'For', before: null, after: audienceLabel(created) },
            {
              field: 'channel',
              label: 'Sent as',
              before: null,
              after: CHANNEL_WORDS[created.channel],
            },
            ...(promo
              ? [{ field: 'promo', label: 'Promo code', before: null, after: promo.code }]
              : []),
          ],
          client,
          related: { staffId: me.id },
        },
        tx,
      );
      return created;
    });
    return this.one(c.id);
  }

  async update(me: Staff, id: string, body: CampaignBody, client: ClientInfo) {
    this.checkAudience(body);
    const promo = await this.promoFor(this.prisma, body, id);
    await this.prisma.$transaction(async (tx) => {
      const before = await this.locked(tx, id);
      if (!canDo('edit', before.status))
        throw apiError(409, 'NOT_EDITABLE', { status: before.status });
      const after = await tx.campaign.update({
        where: { id },
        data: { ...this.columns(body, promo), updatedById: me.id, sentBackReason: null },
      });
      await tx.campaignPick.deleteMany({ where: { campaignId: id } });
      await this.savePicks(tx, id, body);
      if (before.promoId && before.promoId !== promo?.id)
        await tx.promo.updateMany({
          where: { id: before.promoId, forCampaignId: id },
          data: { forCampaignId: null },
        });
      await this.tiePromo(tx, id, promo, body.promoForRecipientsOnly);
      const changes = [
        ['name', 'Name', before.name, after.name],
        ['audience', 'For', audienceLabel(before), audienceLabel(after)],
        ['channel', 'Sent as', CHANNEL_WORDS[before.channel], CHANNEL_WORDS[after.channel]],
        ['title', 'Title', before.title, after.title],
        ['body', 'Message', before.body, after.body],
        ['startsAt', 'Starts', before.startsAt.toISOString(), after.startsAt.toISOString()],
        ['endsAt', 'Ends', before.endsAt?.toISOString() ?? '', after.endsAt?.toISOString() ?? ''],
        ['promo', 'Promo code', before.promoId ?? '', after.promoId ?? ''],
      ]
        .filter(([, , b, a]) => b !== a)
        .map(([field, label, b, a]) => ({
          field: field,
          label: label,
          before: field === 'promo' ? (b ? 'A code' : 'None') : b || null,
          after: field === 'promo' ? (promo?.code ?? 'None') : a || null,
        }));
      await this.audit.write(
        {
          actor: staffActor(me),
          action: 'campaign.changed',
          category: 'administration',
          resource: { type: 'campaign', id, name: after.name },
          outcome: 'success',
          source: 'admin_dashboard',
          changes,
          client,
          related: { staffId: me.id },
        },
        tx,
      );
    });
    return this.one(id);
  }

  /**
   * "Schedule" (or "Send now" when it starts now): counts the audience again and, when it
   * needs approval, waits for a second person; otherwise it is scheduled.
   */
  async submit(me: Staff, id: string, client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      if (!canDo('submit', c.status)) throw apiError(409, 'NOT_EDITABLE', { status: c.status });
      await this.checkReady(tx, c);
      const { eligible } = await countAudience(tx, specOf(c));
      if (eligible === 0) throw apiError(409, 'NOBODY_ELIGIBLE');
      const promo = c.promoId ? await tx.promo.findUnique({ where: { id: c.promoId } }) : null;
      const reasons = approvalReasons({ audience: c.audience, eligible, promo });
      const status = reasons.length ? 'awaiting_approval' : 'scheduled';
      await tx.campaign.update({
        where: { id },
        data: {
          status,
          eligibleCount: eligible,
          countedAt: new Date(),
          approvalReasons: reasons,
          submittedById: me.id,
          submittedAt: new Date(),
          sentBackReason: null,
        },
      });
      await this.write(
        tx,
        me,
        c,
        status === 'scheduled' ? 'campaign.scheduled' : 'campaign.submitted',
        client,
        {
          changes: [
            {
              field: 'status',
              label: 'Status',
              before: STATUS_WORDS[c.status],
              after: STATUS_WORDS[status],
            },
            { field: 'eligible', label: 'People', before: null, after: String(eligible) },
          ],
          ...(reasons.length && { reason: reasons.map((r) => APPROVAL_WORDS[r]).join('; ') }),
        },
      );
    });
    return this.one(id);
  }

  /** A second person approves: it is scheduled. The person who submitted it cannot. */
  async approve(me: Staff, id: string, client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      if (!canDo('approve', c.status)) throw apiError(409, 'NOT_WAITING', { status: c.status });
      if (c.submittedById === me.id || (!c.submittedById && c.createdById === me.id))
        throw apiError(403, 'SAME_PERSON');
      await this.checkReady(tx, c);
      await tx.campaign.update({
        where: { id },
        data: { status: 'scheduled', approvedById: me.id, approvedAt: new Date() },
      });
      await this.write(tx, me, c, 'campaign.approved', client, {
        changes: [
          {
            field: 'status',
            label: 'Status',
            before: STATUS_WORDS[c.status],
            after: STATUS_WORDS.scheduled,
          },
        ],
      });
    });
    return this.one(id);
  }

  async sendBack(me: Staff, id: string, reason: string, client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      if (!canDo('reject', c.status)) throw apiError(409, 'NOT_WAITING', { status: c.status });
      await tx.campaign.update({
        where: { id },
        data: { status: 'draft', sentBackReason: reason },
      });
      await this.write(tx, me, c, 'campaign.sent_back', client, {
        reason,
        changes: [
          {
            field: 'status',
            label: 'Status',
            before: STATUS_WORDS[c.status],
            after: STATUS_WORDS.draft,
          },
        ],
      });
    });
    return this.one(id);
  }

  async pause(me: Staff, id: string, client: ClientInfo) {
    return this.move(me, id, 'pause', 'paused', 'campaign.paused', client, {
      pausedAt: new Date(),
    });
  }

  async resume(me: Staff, id: string, client: ClientInfo) {
    const c = await this.prisma.campaign.findUnique({ where: { id } });
    if (!c) throw apiError(404, 'NOT_FOUND');
    if (c.endsAt && c.endsAt <= new Date()) throw apiError(409, 'ALREADY_ENDED');
    // Back to sending when it had started, else to waiting for its start.
    const to = c.launchedAt ? 'sending' : 'scheduled';
    return this.move(me, id, 'resume', to, 'campaign.resumed', client, {
      pausedAt: null,
      endReason: null,
    });
  }

  async cancel(me: Staff, id: string, reason: string, client: ClientInfo) {
    const c = await this.move(
      me,
      id,
      'cancel',
      'cancelled',
      'campaign.cancelled',
      client,
      {
        cancelledAt: new Date(),
        cancelReason: reason,
      },
      reason,
    );
    // A code only for this campaign's people stops with it.
    return c;
  }

  async results(id: string): Promise<z.infer<typeof resultsView>> {
    const c = await this.prisma.campaign.findUnique({ where: { id }, include: { promo: true } });
    if (!c) throw apiError(404, 'NOT_FOUND');
    const [counts, given, opened, groups] = await Promise.all([
      countAudience(this.prisma, specOf(c)),
      this.prisma.notification.count({ where: { campaignId: id } }),
      this.prisma.notification.count({ where: { campaignId: id, openedAt: { not: null } } }),
      this.prisma.notificationDelivery.groupBy({
        by: ['channel', 'status'],
        where: { notification: { campaignId: id } },
        _count: { _all: true },
      }),
    ]);
    const tally = (channel: 'push' | 'sms') => {
      const n = (s: string[]) =>
        groups
          .filter((g) => g.channel === channel && s.includes(g.status))
          .reduce((a, g) => a + g._count._all, 0);
      return {
        queued: n(['queued', 'sending']),
        sent: n(['sent']),
        failed: n(['failed']),
        skipped: n(['skipped']),
      };
    };
    let promo: z.infer<typeof resultsView>['promo'] = null;
    if (c.promo) {
      const [all, mine] = await Promise.all([
        this.prisma.promoRedemption.aggregate({
          where: { promoId: c.promo.id },
          _count: { _all: true },
          _sum: { discountP: true },
        }),
        this.prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM promo_redemptions r
          WHERE r.promo_id = ${c.promo.id}::uuid
            AND EXISTS (SELECT 1 FROM notifications n
                        WHERE n.campaign_id = ${id}::uuid AND n.user_id = r.customer_id)`,
      ]);
      promo = {
        code: c.promo.code,
        uses: all._count._all,
        usesByRecipients: Number(mine[0]?.n ?? 0),
        discountGiven: toCedis(all._sum.discountP ?? 0),
      };
    }
    return {
      id,
      name: c.name,
      status: c.status,
      // Before sending, the live count; after, what it was when it was counted.
      intended: counts.intended,
      eligible: c.launchedAt ? c.eligibleCount : counts.eligible,
      given,
      push: tally('push'),
      sms: tally('sms'),
      opened: openedFigure(c.channel, opened),
      promo,
      launchedAt: c.launchedAt?.toISOString() ?? null,
      finishedAt: c.finishedAt?.toISOString() ?? null,
    };
  }

  /** A CSV of the results (counts only: no names or phone numbers). Audited. */
  async exportCsv(me: Staff, id: string, client: ClientInfo) {
    const r = await this.results(id);
    const rows: [string, string | number][] = [
      ['Campaign', r.name],
      ['Status', STATUS_WORDS[r.status]],
      ['Started', r.launchedAt ?? ''],
      ['Finished', r.finishedAt ?? ''],
      ['People the audience describes', r.intended],
      ['People who could get it', r.eligible],
      ['People given it', r.given],
      ['App alerts sent', r.push.sent],
      ['App alerts failed', r.push.failed],
      ['App alerts not sent (switched off or no phone)', r.push.skipped],
      ['App alerts waiting', r.push.queued],
      ['Texts sent', r.sms.sent],
      ['Texts failed', r.sms.failed],
      ['Texts not sent', r.sms.skipped],
      ['Texts waiting', r.sms.queued],
      ['Opened (tapped the app alert)', r.opened ?? 'Not measured for texts'],
      ...(r.promo
        ? ([
            ['Promo code', r.promo.code],
            ['Code uses', r.promo.uses],
            ['Code uses by people who got it', r.promo.usesByRecipients],
            ['Discount given (GHS)', r.promo.discountGiven],
          ] as [string, string | number][])
        : []),
    ];
    const esc = (v: string | number) => {
      const s = String(v);
      // Quote, and stop spreadsheet formulas (a value starting with = + - @).
      const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const csv = ['Measure,Value', ...rows.map(([k, v]) => `${esc(k)},${esc(v)}`)].join('\r\n');
    const c = await this.prisma.campaign.findUniqueOrThrow({ where: { id } });
    await this.write(this.prisma, me, c, 'campaign.exported', client, {});
    return csv;
  }

  // ——— Helpers ———

  private checkAudience(b: AudienceBody) {
    if (b.audience === 'customers_lapsed' && !b.lapsedDays)
      throw apiError(422, 'INVALID', { field: 'lapsedDays' });
    if (
      (b.audience === 'selected_customers' || b.audience === 'selected_drivers') &&
      !b.picks.length
    )
      throw apiError(422, 'INVALID', { field: 'picks' });
    if (appOf(b.audience) === 'driver' && b.audience !== 'selected_drivers' && b.lapsedDays)
      throw apiError(422, 'INVALID', { field: 'lapsedDays' });
  }

  private columns(b: CampaignBody, promo: Promo | null) {
    const startsAt = new Date(b.startsAt);
    const endsAt = b.endsAt ? new Date(b.endsAt) : null;
    const problem = windowProblem(startsAt, endsAt);
    if (problem) throw apiError(422, problem, { field: 'endsAt' });
    if (!!b.occasionOn !== !!b.occasionId) throw apiError(422, 'INVALID', { field: 'occasionOn' });
    return {
      name: b.name,
      description: b.description,
      occasionId: b.occasionId ?? null,
      occasionOn: b.occasionOn ? new Date(b.occasionOn) : null,
      audience: b.audience,
      lapsedDays: b.audience === 'customers_lapsed' ? (b.lapsedDays ?? null) : null,
      regions: b.regions,
      truckCategories: b.truckCategories,
      channel: b.channel,
      title: b.title,
      body: b.body,
      promoId: promo?.id ?? null,
      startsAt,
      endsAt,
    };
  }

  /** The promo code named, which must be live and work for customers. */
  private async promoFor(db: Db, b: CampaignBody, campaignId?: string) {
    if (!b.promoCode) return null;
    if (appOf(b.audience) === 'driver')
      throw apiError(422, 'PROMO_FOR_CUSTOMERS', { field: 'promoCode' });
    const p = await db.promo.findUnique({ where: { code: b.promoCode.toUpperCase() } });
    if (!p) throw apiError(404, 'PROMO_UNKNOWN', { field: 'promoCode' });
    if ((await promoStatus(db, p)) !== 'live')
      throw apiError(409, 'PROMO_ENDED', { field: 'promoCode' });
    if (p.forCampaignId && p.forCampaignId !== campaignId)
      throw apiError(409, 'PROMO_TAKEN', { field: 'promoCode' });
    if (p.forBirthdays) throw apiError(409, 'PROMO_TAKEN', { field: 'promoCode' });
    return p;
  }

  /** "Only people who got this campaign": the code is tied to it (refused once anyone has used it). */
  private async tiePromo(
    tx: Prisma.TransactionClient,
    campaignId: string,
    promo: Promo | null,
    only: boolean,
  ) {
    if (!promo) return;
    if (!only) {
      if (promo.forCampaignId === campaignId)
        await tx.promo.update({ where: { id: promo.id }, data: { forCampaignId: null } });
      return;
    }
    if (promo.forCampaignId === campaignId) return;
    if (await tx.promoRedemption.count({ where: { promoId: promo.id } }))
      throw apiError(409, 'PROMO_ALREADY_USED', { field: 'promoCode' });
    await tx.promo.update({ where: { id: promo.id }, data: { forCampaignId: campaignId } });
  }

  private async savePicks(tx: Prisma.TransactionClient, campaignId: string, b: AudienceBody) {
    if (b.audience !== 'selected_customers' && b.audience !== 'selected_drivers') return;
    const ids = [...new Set(b.picks)];
    const found =
      b.audience === 'selected_drivers'
        ? await tx.driverProfile.findMany({
            where: { userId: { in: ids } },
            select: { userId: true },
          })
        : await tx.customerProfile.findMany({
            where: { userId: { in: ids } },
            select: { userId: true },
          });
    if (found.length !== ids.length) throw apiError(422, 'INVALID', { field: 'picks' });
    await tx.campaignPick.createMany({ data: ids.map((userId) => ({ campaignId, userId })) });
  }

  /** Everything that must be true before it can be scheduled or approved. */
  private async checkReady(db: Db, c: Campaign) {
    const problem = windowProblem(c.startsAt, c.endsAt);
    if (problem) throw apiError(422, problem, { field: 'endsAt' });
    if (c.occasionId && c.occasionOn) {
      const p = await this.occasions.dayProblem(
        db,
        c.occasionId,
        c.occasionOn.toISOString().slice(0, 10),
      );
      if (p) throw apiError(409, p);
    }
    if (c.promoId) {
      const promo = await db.promo.findUnique({ where: { id: c.promoId } });
      if (!promo || (await promoStatus(db, promo)) !== 'live') throw apiError(409, 'PROMO_ENDED');
    }
  }

  private async locked(tx: Prisma.TransactionClient, id: string) {
    const [row] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM campaigns WHERE id = ${id}::uuid FOR UPDATE`;
    if (!row) throw apiError(404, 'NOT_FOUND');
    return tx.campaign.findUniqueOrThrow({ where: { id } });
  }

  private async move(
    me: Staff,
    id: string,
    action: CampaignAction,
    to: Campaign['status'],
    auditAction: string,
    client: ClientInfo,
    data: Prisma.CampaignUpdateInput,
    reason?: string,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      if (!canDo(action, c.status)) throw apiError(409, 'NOT_ALLOWED_NOW', { status: c.status });
      await tx.campaign.update({
        where: { id },
        data: { ...data, status: to, updatedById: me.id },
      });
      await this.write(tx, me, c, auditAction, client, {
        ...(reason && { reason }),
        changes: [
          {
            field: 'status',
            label: 'Status',
            before: STATUS_WORDS[c.status],
            after: STATUS_WORDS[to],
          },
        ],
      });
    });
    return this.one(id);
  }

  private write(
    db: Db,
    me: Staff,
    c: Campaign,
    action: string,
    client: ClientInfo,
    extra: {
      reason?: string;
      changes?: { field: string; label: string; before: string | null; after: string | null }[];
    },
  ) {
    return this.audit.write(
      {
        actor: staffActor(me),
        action,
        category: 'administration',
        resource: { type: 'campaign', id: c.id, name: c.name },
        outcome: 'success',
        source: 'admin_dashboard',
        ...(extra.reason && { reason: extra.reason }),
        changes: extra.changes ?? [],
        client,
        related: { staffId: me.id },
      },
      db,
    );
  }

  private async views(rows: Full[]): Promise<z.infer<typeof campaignView>[]> {
    const ids = rows.map((r) => r.id);
    const [given, opened, staff, pickNames] = await Promise.all([
      this.prisma.notification.groupBy({
        by: ['campaignId'],
        where: { campaignId: { in: ids } },
        _count: { _all: true },
      }),
      this.prisma.notification.groupBy({
        by: ['campaignId'],
        where: { campaignId: { in: ids }, openedAt: { not: null } },
        _count: { _all: true },
      }),
      this.prisma.staff.findMany({
        where: { id: { in: rows.map((r) => r.submittedById).filter((x): x is string => !!x) } },
        select: { id: true, fullName: true },
      }),
      this.names(rows),
    ]);
    const givenOf = new Map(given.map((g) => [g.campaignId, g._count._all]));
    const openedOf = new Map(opened.map((g) => [g.campaignId, g._count._all]));
    const staffOf = new Map(staff.map((s) => [s.id, s.fullName]));
    const out: z.infer<typeof campaignView>[] = [];
    for (const c of rows) {
      out.push({
        id: c.id,
        name: c.name,
        description: c.description,
        occasion: c.occasion
          ? {
              id: c.occasion.id,
              name: c.occasion.name,
              on: c.occasionOn?.toISOString().slice(0, 10) ?? null,
            }
          : null,
        audience: c.audience,
        audienceLabel: audienceLabel(c),
        lapsedDays: c.lapsedDays,
        regions: c.regions,
        truckCategories: c.truckCategories,
        picks: c.picks.map((p) => ({
          id: p.userId,
          name: pickNames.get(`${appOf(c.audience)}:${p.userId}`) ?? 'Removed account',
        })),
        channel: c.channel,
        title: c.title,
        body: c.body,
        promo: c.promo
          ? {
              code: c.promo.code,
              gives: promoGives(c.promo),
              status: await promoStatus(this.prisma, c.promo),
              forRecipientsOnly: c.promo.forCampaignId === c.id,
            }
          : null,
        startsAt: c.startsAt.toISOString(),
        endsAt: c.endsAt?.toISOString() ?? null,
        status: c.status,
        eligibleCount: c.eligibleCount,
        countedAt: c.countedAt?.toISOString() ?? null,
        approval: {
          reasons: (c.approvalReasons as ApprovalReason[]).map((code) => ({
            code,
            words: APPROVAL_WORDS[code] ?? code,
          })),
          submittedBy: c.submittedById
            ? (staffOf.get(c.submittedById) ?? 'A former team member')
            : null,
          approvedBy: c.approvedBy?.fullName ?? null,
          approvedAt: c.approvedAt?.toISOString() ?? null,
          sentBackReason: c.sentBackReason,
        },
        progress: {
          given: givenOf.get(c.id) ?? 0,
          opened: openedOf.get(c.id) ?? 0,
          finishedAt: c.finishedAt?.toISOString() ?? null,
        },
        endReason: c.endReason,
        cancelReason: c.cancelReason,
        createdBy: c.createdBy.fullName,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
      });
    }
    return out;
  }

  /**
   * Names of chosen people, by app and id: someone who is both a customer and a driver shows
   * the name of the side the campaign is for.
   */
  private async names(rows: Full[]) {
    const out = new Map<string, string>();
    const of = (app: 'customer' | 'driver') => [
      ...new Set(
        rows.filter((r) => appOf(r.audience) === app).flatMap((r) => r.picks.map((p) => p.userId)),
      ),
    ];
    const drivers = of('driver');
    const customers = of('customer');
    const [d, c] = await Promise.all([
      drivers.length
        ? this.prisma.driverProfile.findMany({
            where: { userId: { in: drivers } },
            select: { userId: true, fullName: true },
          })
        : [],
      customers.length
        ? this.prisma.customerProfile.findMany({
            where: { userId: { in: customers } },
            select: { userId: true, fullName: true },
          })
        : [],
    ]);
    for (const x of c) out.set(`customer:${x.userId}`, x.fullName ?? 'Customer');
    for (const x of d) out.set(`driver:${x.userId}`, x.fullName ?? 'Driver');
    return out;
  }
}
