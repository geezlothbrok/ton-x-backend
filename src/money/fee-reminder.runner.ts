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
import { AdminFeesService } from './admin-fees.service.js';
import { AUTO_REMIND_HOUR } from './ledger.rules.js';

/** How often the reminder sweep looks for fees whose day it is. */
const SWEEP_MS = 15 * 60_000;

/**
 * Automatic fee reminders (D-086): a BullMQ sweep every 15 minutes (one run at a time
 * across copies) that, from 9:00 Ghana time, reminds drivers whose fees are due tomorrow,
 * due today, or 1, 3, 7 (then every 7) days late. Off with FEE_REMINDERS=off and on API-only
 * copies.
 */
@Injectable()
export class FeeReminderRunner
  implements OnModuleInit, BeforeApplicationShutdown, OnApplicationShutdown
{
  private readonly logger = new Logger('FeeReminders');
  private queue?: Queue;
  private worker?: Worker;
  private connections: Redis[] = [];

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly fees: AdminFeesService,
  ) {}

  async onModuleInit() {
    if (this.config.get('FEE_REMINDERS', { infer: true }) !== 'on') return;
    const url = this.config.get('REDIS_URL', { infer: true });
    const connect = () => {
      const r = new Redis(url, { maxRetriesPerRequest: null });
      r.on('error', (e: Error) => this.logger.warn(`Redis connection problem: ${e.message}`));
      this.connections.push(r);
      return r;
    };
    this.queue = new Queue('fee-reminders', {
      connection: connect(),
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 50 },
    });
    if (this.config.get('APP_ROLE', { infer: true }) !== 'api') {
      this.worker = new Worker(
        'fee-reminders',
        async () => {
          await this.sweep();
        },
        { connection: connect(), concurrency: 1 },
      );
      this.worker.on('failed', (_job, err) =>
        this.logger.warn(`Fee reminder sweep failed: ${err.message}`),
      );
    }
    await this.queue.upsertJobScheduler('sweep', { every: SWEEP_MS }, { name: 'sweep' });
  }

  /** Ghana time is UTC all year. */
  async sweep(now = new Date()) {
    if (now.getUTCHours() < AUTO_REMIND_HOUR) return { reminded: 0 };
    const res = await this.fees.autoRemind(now);
    if (res.reminded) this.logger.log(`Reminded ${res.reminded} driver fee(s)`);
    return res;
  }

  async beforeApplicationShutdown() {
    await this.worker?.close().catch(() => undefined);
  }

  async onApplicationShutdown() {
    await this.queue?.close().catch(() => undefined);
    await Promise.all(this.connections.map((r) => r.quit().catch(() => r.disconnect())));
  }
}
