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
import type { Env } from '../config/env.js';
import { AdminFeesService } from '../money/admin-fees.service.js';
import { AUTO_REMIND_HOUR } from '../money/ledger.rules.js';
import { RenewalsService } from '../renewals/renewals.service.js';
import { PickupReminders } from './pickup-reminders.js';
import { jobFailures } from '../metrics/metrics.js';

/** How often the reminder sweep looks for fees and papers whose day it is. */
const SWEEP_MS = 15 * 60_000;

/**
 * Automatic reminders: a BullMQ sweep every 15 minutes (one run at a time
 * across copies) that, from 9:00 Ghana time, reminds drivers whose fees are due tomorrow,
 * today or are late (D-086), and whose licence, roadworthy or insurance ends soon or has
 * ended (D-087), and customers whose later trip is picked up within the hour (D-098). Off
 * with REMINDERS=off and on API-only copies.
 */
@Injectable()
export class RemindersRunner
  implements OnModuleInit, BeforeApplicationShutdown, OnApplicationShutdown
{
  private readonly logger = new Logger('Reminders');
  private queue?: Queue;
  private worker?: Worker;
  private connections: Redis[] = [];

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly fees: AdminFeesService,
    private readonly papers: RenewalsService,
    private readonly pickups: PickupReminders,
  ) {}

  async onModuleInit() {
    if (this.config.get('REMINDERS', { infer: true }) !== 'on') return;
    const url = this.config.get('REDIS_URL', { infer: true });
    const connect = () => {
      const r = new Redis(url, { maxRetriesPerRequest: null });
      r.on('error', (e: Error) => this.logger.warn(`Redis connection problem: ${e.message}`));
      this.connections.push(r);
      return r;
    };
    this.queue = new Queue('reminders', {
      connection: connect(),
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 50 },
    });
    if (this.config.get('APP_ROLE', { infer: true }) !== 'api') {
      this.worker = new Worker(
        'reminders',
        async () => {
          await this.sweep();
        },
        { connection: connect(), concurrency: 1 },
      );
      this.worker.on('failed', (_job, err) => {
        jobFailures.inc({ queue: 'reminders' });
        this.logger.warn(`Reminder sweep failed: ${err.message}`);
      });
    }
    await this.queue.upsertJobScheduler('sweep', { every: SWEEP_MS }, { name: 'sweep' });
  }

  /** Ghana time is UTC all year. */
  async sweep(now = new Date()) {
    // Later pickups start at 6:00 (D-098), before the drivers' reminders begin.
    const pickups = await this.pickups.remind(now);
    const evening = await this.pickups.eveningBefore(now);
    if (pickups || evening)
      this.logger.log(`Reminded ${pickups} pickup(s), ${evening} driver(s) for tomorrow`);
    if (now.getUTCHours() < AUTO_REMIND_HOUR) return { fees: 0, papers: 0, pickups, evening };
    const fees = (await this.fees.autoRemind(now)).reminded;
    const papers = (await this.papers.autoRemind(now)).reminded;
    if (fees || papers) this.logger.log(`Reminded ${fees} fee(s) and ${papers} paper(s)`);
    return { fees, papers, pickups, evening };
  }

  async beforeApplicationShutdown() {
    await this.worker?.close().catch(() => undefined);
  }

  async onApplicationShutdown() {
    await this.queue?.close().catch(() => undefined);
    await Promise.all(this.connections.map((r) => r.quit().catch(() => r.disconnect())));
  }
}
