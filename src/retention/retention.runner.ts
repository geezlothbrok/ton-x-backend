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
import { RetentionService } from './retention.service.js';
import { jobFailures } from '../metrics/metrics.js';

/** How often the deletion sweep runs. Each run is small and safe to repeat. */
const SWEEP_MS = 60 * 60_000;

/**
 * The deletion job (D-035, D-036, D-088): a BullMQ sweep every hour (one run at a time
 * across copies) that deletes finished complaints 21 days after they were last touched,
 * unless held, and audit records older than 90 days. Off with RETENTION=off and on
 * API-only copies.
 */
@Injectable()
export class RetentionRunner
  implements OnModuleInit, BeforeApplicationShutdown, OnApplicationShutdown
{
  private readonly logger = new Logger('Retention');
  private queue?: Queue;
  private worker?: Worker;
  private connections: Redis[] = [];

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly retention: RetentionService,
  ) {}

  async onModuleInit() {
    if (this.config.get('RETENTION', { infer: true }) !== 'on') return;
    const url = this.config.get('REDIS_URL', { infer: true });
    const connect = () => {
      const r = new Redis(url, { maxRetriesPerRequest: null });
      r.on('error', (e: Error) => this.logger.warn(`Redis connection problem: ${e.message}`));
      this.connections.push(r);
      return r;
    };
    this.queue = new Queue('retention', {
      connection: connect(),
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 50 },
    });
    if (this.config.get('APP_ROLE', { infer: true }) !== 'api') {
      this.worker = new Worker(
        'retention',
        async () => {
          await this.sweep();
        },
        { connection: connect(), concurrency: 1 },
      );
      this.worker.on('failed', (_job, err) => {
        jobFailures.inc({ queue: 'retention' });
        this.logger.warn(`Deletion sweep failed: ${err.message}`);
      });
    }
    await this.queue.upsertJobScheduler('sweep', { every: SWEEP_MS }, { name: 'sweep' });
  }

  sweep(now = new Date()) {
    return this.retention.sweep(now);
  }

  async beforeApplicationShutdown() {
    await this.worker?.close().catch(() => undefined);
  }

  async onApplicationShutdown() {
    await this.queue?.close().catch(() => undefined);
    await Promise.all(this.connections.map((r) => r.quit().catch(() => r.disconnect())));
  }
}
