import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { AuditService } from '../audit/audit.service.js';
import type { Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Campaign } from '../generated/prisma/client.js';
import { campaignDraft, birthdayDraft } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { promoStatus } from '../promos/promos.service.js';
import { nextBatch } from './audience.js';
import { appOf, isBirthday } from './campaign.rules.js';
import { specOf } from './campaigns.service.js';
import { jobFailures } from '../metrics/metrics.js';

/** How often due campaigns are started and sending ones moved on. */
const SWEEP_MS = 15_000;
/** People per batch, and batches per campaign per sweep (then the next campaign gets a turn). */
export const BATCH = 500;
const BATCHES_PER_SWEEP = 10;
/** Birthday greetings go out from this hour, Ghana time. */
const BIRTHDAY_HOUR = 8;

const SYSTEM = { type: 'system' as const, id: null, role: 'Campaigns', name: 'Campaigns' };

/**
 * Sends campaigns and birthday greetings (Spec §24 F, H; D-062). The database is the
 * source of truth: a sweep every 15 s (BullMQ, one run at a time across copies) starts
 * campaigns whose time has come and gives each sending campaign its next batches.
 *
 * Before every batch the campaign is checked again: still sending, inside its window, its
 * promo code still live; and the batch is taken from people who are eligible now (switched
 * marketing on, not blocked, not deleted). Each person gets one notification keyed
 * `campaign:<id>`, so a retry or a second copy can never send twice. The notification queue
 * then sends them at its own pace.
 */
@Injectable()
export class CampaignRunner
  implements OnModuleInit, BeforeApplicationShutdown, OnApplicationShutdown
{
  private readonly logger = new Logger('Campaigns');
  private queue?: Queue;
  private worker?: Worker;
  private connections: Redis[] = [];
  private birthdaysDoneOn?: string;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  async onModuleInit() {
    const url = this.config.get('REDIS_URL', { infer: true });
    const connect = () => {
      const r = new Redis(url, { maxRetriesPerRequest: null });
      r.on('error', (e: Error) => this.logger.warn(`Redis connection problem: ${e.message}`));
      this.connections.push(r);
      return r;
    };
    this.queue = new Queue('campaigns', {
      connection: connect(),
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 50 },
    });
    if (this.config.get('APP_ROLE', { infer: true }) !== 'api') {
      this.worker = new Worker(
        'campaigns',
        async () => {
          await this.sweep();
        },
        // One sweep at a time per copy; the row locks below keep copies apart.
        { connection: connect(), concurrency: 1 },
      );
      this.worker.on('failed', (_job, err) => {
        jobFailures.inc({ queue: 'campaigns' });
        this.logger.warn(`Campaign sweep failed: ${err.message}`);
      });
    }
    await this.queue.upsertJobScheduler('sweep', { every: SWEEP_MS }, { name: 'sweep' });
  }

  /** Start soon (after "Send now"). */
  async kick() {
    await this.queue
      ?.add('sweep', {}, { jobId: 'sweep-now', delay: 250 })
      .catch((e: Error) => this.logger.warn(`Could not queue campaigns: ${e.message}`));
  }

  async sweep(now = new Date()) {
    await this.start(now);
    const sending = await this.prisma.campaign.findMany({
      where: { status: 'sending' },
      select: { id: true },
      orderBy: { launchedAt: 'asc' },
    });
    for (const { id } of sending) {
      for (let i = 0; i < BATCHES_PER_SWEEP; i++) if (!(await this.step(id, now))) break;
    }
    await this.birthdays(now);
  }

  /** Scheduled campaigns whose start has come begin sending. */
  private async start(now: Date) {
    const due = await this.prisma.campaign.findMany({
      where: { status: 'scheduled', startsAt: { lte: now } },
      select: { id: true },
    });
    for (const { id } of due) {
      const moved = await this.prisma.campaign.updateMany({
        where: { id, status: 'scheduled' },
        data: { status: 'sending', launchedAt: now },
      });
      if (moved.count) {
        const c = await this.prisma.campaign.findUniqueOrThrow({ where: { id } });
        await this.audit.write({
          actor: SYSTEM,
          action: 'campaign.launched',
          category: 'administration',
          resource: { type: 'campaign', id, name: c.name },
          outcome: 'success',
          source: 'background_job',
          changes: [{ field: 'status', label: 'Status', before: 'Scheduled', after: 'Sending' }],
        });
      }
    }
  }

  /**
   * One batch for one campaign, in one transaction holding the campaign's row lock (another
   * copy skips it). Answers whether there may be more to send now.
   */
  async step(id: string, now = new Date()): Promise<boolean> {
    let more = false;
    let sent = 0;
    await this.prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM campaigns WHERE id = ${id}::uuid AND status = 'sending' FOR UPDATE SKIP LOCKED`;
        if (!row) return;
        const c = await tx.campaign.findUniqueOrThrow({ where: { id }, include: { promo: true } });
        // Checked again before every batch (Spec §24 H).
        if (c.endsAt && c.endsAt <= now) return this.finish(tx, c, now, 'window_ended');
        if (c.promo && (await promoStatus(tx, c.promo)) !== 'live')
          return this.stop(tx, c, 'promo_ended');
        const people = await nextBatch(tx, specOf(c), c.cursorUserId, BATCH);
        if (!people.length) return this.finish(tx, c, now, null);
        const app = appOf(c.audience);
        const draft = campaignDraft(app, {
          title: c.title,
          body: c.body,
          promoCode: c.promo?.code ?? null,
        });
        const ids = await this.notifications.notifyMany(
          tx,
          people.map((userId) => ({
            userId,
            app,
            draft,
            campaignId: c.id,
            dedupeKey: `campaign:${c.id}`,
            sms: c.channel === 'both',
            smsOnly: c.channel === 'sms',
            ...(c.endsAt && { expiresAt: c.endsAt }),
          })),
        );
        sent = ids.length;
        await tx.campaign.update({
          where: { id },
          data: { cursorUserId: people[people.length - 1] },
        });
        if (people.length < BATCH) return this.finish(tx, c, now, null);
        more = true;
      },
      { timeout: 60_000 },
    );
    if (sent) this.notifications.kick();
    return more;
  }

  private async finish(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    c: Campaign,
    now: Date,
    why: string | null,
  ) {
    await tx.campaign.update({
      where: { id: c.id },
      data: { status: 'done', finishedAt: now, endReason: why },
    });
    await this.audit.write(
      {
        actor: SYSTEM,
        action: 'campaign.finished',
        category: 'administration',
        resource: { type: 'campaign', id: c.id, name: c.name },
        outcome: 'success',
        source: 'background_job',
        ...(why === 'window_ended' && { reason: 'Its end time came before everyone was reached' }),
        changes: [{ field: 'status', label: 'Status', before: 'Sending', after: 'Finished' }],
      },
      tx,
    );
  }

  /** Paused by the system (its promo code ended): staff decide what to do. */
  private async stop(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    c: Campaign,
    why: string,
  ) {
    await tx.campaign.update({
      where: { id: c.id },
      data: { status: 'paused', pausedAt: new Date(), endReason: why },
    });
    await this.audit.write(
      {
        actor: SYSTEM,
        action: 'campaign.paused',
        category: 'administration',
        resource: { type: 'campaign', id: c.id, name: c.name },
        outcome: 'success',
        source: 'background_job',
        reason: 'Its promo code ended',
        changes: [{ field: 'status', label: 'Status', before: 'Sending', after: 'Paused' }],
      },
      tx,
    );
  }

  /**
   * Birthday greetings (Spec §24 F): from 8:00 Ghana time, once a day per copy, to people
   * who gave a date of birth and turned birthday greetings on. The key `birthday:<year>`
   * makes it once a year per person, whatever retries or copies do.
   */
  async birthdays(now = new Date()) {
    const today = now.toISOString().slice(0, 10);
    if (this.birthdaysDoneOn === today || now.getUTCHours() < BIRTHDAY_HOUR) return;
    const greetings = await this.prisma.birthdayGreeting.findMany({
      where: { enabled: true },
      include: { promo: true },
    });
    const [y, m, d] = today.split('-').map(Number) as [number, number, number];
    // 29 February birthdays are greeted on 28 February in other years.
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const alsoLeapDay = m === 2 && d === 28 && !leap;
    for (const g of greetings) {
      if (g.app !== 'customer' && g.app !== 'driver') continue;
      const app = g.app;
      const table = g.app === 'customer' ? 'customer_profiles' : 'driver_profiles';
      const approved = g.app === 'driver' ? `AND p.approval = 'approved'` : '';
      const rows = await this.prisma.$queryRawUnsafe<{ user_id: string; dob: Date }[]>(
        `SELECT p.user_id, p.date_of_birth AS dob FROM ${table} p JOIN users u ON u.id = p.user_id
         WHERE p.birthday_greetings AND p.date_of_birth IS NOT NULL AND u.deleted_at IS NULL ${approved}
           AND ((EXTRACT(MONTH FROM p.date_of_birth) = $1 AND EXTRACT(DAY FROM p.date_of_birth) = $2)
                OR ($3 AND EXTRACT(MONTH FROM p.date_of_birth) = 2 AND EXTRACT(DAY FROM p.date_of_birth) = 29))`,
        m,
        d,
        alsoLeapDay,
      );
      const people = rows.filter((r) => isBirthday(r.dob.toISOString().slice(0, 10), today));
      if (!people.length) continue;
      const promoLive = g.promo && (await promoStatus(this.prisma, g.promo)) === 'live';
      const draft = birthdayDraft(app, {
        title: g.title,
        body: g.body,
        promoCode: promoLive ? g.promo!.code : null,
      });
      for (let i = 0; i < people.length; i += BATCH)
        await this.notifications.notifyMany(
          this.prisma,
          people.slice(i, i + BATCH).map((p) => ({
            userId: p.user_id,
            app,
            draft,
            dedupeKey: `birthday:${y}`,
            // Not worth sending after the day.
            expiresAt: new Date(`${today}T23:59:59Z`),
          })),
        );
      this.notifications.kick();
    }
    this.birthdaysDoneOn = today;
  }

  async beforeApplicationShutdown() {
    await this.worker?.close().catch(() => undefined);
  }

  async onApplicationShutdown() {
    await this.queue?.close().catch(() => undefined);
    await Promise.all(this.connections.map((r) => r.quit().catch(() => r.disconnect())));
  }
}
