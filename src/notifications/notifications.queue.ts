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
import { jobFailures } from '../metrics/metrics.js';

/** How often waiting deliveries are looked for (new ones, and retries that are due). */
const SWEEP_MS = 5_000;

/**
 * The notification job queue (BullMQ on Redis, D-056). One job, `send`, takes the
 * deliveries that are due from the database and sends them; it runs every 5 seconds and
 * right after something is saved. The database is the outbox, so a restart or a second API
 * copy never loses or doubles a delivery (each is claimed with a lock that runs out).
 */
@Injectable()
export class NotificationsQueue
  implements OnModuleInit, BeforeApplicationShutdown, OnApplicationShutdown
{
  private readonly logger = new Logger('Notifications');
  private queue?: Queue;
  private worker?: Worker;
  private connections: Redis[] = [];
  private readonly handlers: (() => Promise<void>)[] = [];

  constructor(private readonly config: ConfigService<Env, true>) {}

  /** What `send` does: the notification deliveries and the email outbox (D-100) register. */
  on(handler: () => Promise<void>) {
    this.handlers.push(handler);
  }

  async onModuleInit() {
    const url = this.config.get('REDIS_URL', { infer: true });
    const connect = () => {
      const r = new Redis(url, { maxRetriesPerRequest: null });
      r.on('error', (e: Error) => this.logger.warn(`Redis connection problem: ${e.message}`));
      this.connections.push(r);
      return r;
    };
    this.queue = new Queue('notifications', {
      connection: connect(),
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 100 },
    });
    // APP_ROLE=api: this copy only adds jobs; a worker copy runs them (D-061).
    if (this.config.get('APP_ROLE', { infer: true }) !== 'api') {
      this.worker = new Worker(
        'notifications',
        async () => {
          // Each outbox on its own: one failing does not hold the other back.
          const runs = await Promise.allSettled(this.handlers.map((h) => h()));
          const failed = runs.find((r) => r.status === 'rejected');
          if (failed) throw failed.reason;
        },
        { connection: connect(), concurrency: 1 },
      );
      this.worker.on('failed', (_job, err) => {
        jobFailures.inc({ queue: 'notifications' });
        this.logger.warn(`Sending notifications failed: ${err.message}`);
      });
    }
    await this.queue.upsertJobScheduler('send', { every: SWEEP_MS }, { name: 'send' });
  }

  /** Send soon. Asking again while one is waiting adds nothing. */
  async kick() {
    await this.queue
      ?.add('send', {}, { jobId: 'send-now', delay: 250 })
      .catch((e: Error) => this.logger.warn(`Could not queue sending: ${e.message}`));
  }

  /** Stop taking jobs and let the running ones finish while the database is still there. */
  async beforeApplicationShutdown() {
    await this.worker?.close().catch(() => undefined);
  }

  async onApplicationShutdown() {
    await this.queue?.close().catch(() => undefined);
    await Promise.all(this.connections.map((r) => r.quit().catch(() => r.disconnect())));
  }
}
