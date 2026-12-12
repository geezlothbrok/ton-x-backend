import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import type { Env } from '../config/env.js';
import { jobFailures } from '../metrics/metrics.js';

type Handler = (data: { bookingId?: string }) => Promise<void>;

/** How often the safety sweep runs (late searches, stale drivers, missed timers). */
const SWEEP_MS = 30_000;

/**
 * The dispatch job queue (BullMQ on Redis, D-051). Timers live in Redis, not in this
 * process, so an offer still ends after 20 seconds when the API restarts, and with
 * several API copies each timer runs once.
 *
 * Jobs: `advance` (look at one booking again: an offer ran out, or time to ask the next
 * driver) and `sweep` (every 30 seconds: later loads due for a search, searches past
 * their time, drivers whose phone stopped sending).
 */
@Injectable()
export class DispatchQueue
  implements OnModuleInit, BeforeApplicationShutdown, OnApplicationShutdown
{
  private readonly logger = new Logger('Dispatch');
  private queue?: Queue;
  private worker?: Worker;
  private connections: Redis[] = [];
  private handlers: { advance?: Handler; sweep?: Handler } = {};

  constructor(private readonly config: ConfigService<Env, true>) {}

  /** The dispatch service registers what each job does. */
  on(name: 'advance' | 'sweep', handler: Handler) {
    this.handlers[name] = handler;
  }

  async onModuleInit() {
    const url = this.config.get('REDIS_URL', { infer: true });
    // BullMQ needs its own connections, with no per-command retry limit.
    const connect = () => {
      const r = new Redis(url, { maxRetriesPerRequest: null });
      r.on('error', (e: Error) => this.logger.warn(`Redis connection problem: ${e.message}`));
      this.connections.push(r);
      return r;
    };
    this.queue = new Queue('dispatch', {
      connection: connect(),
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 200, attempts: 3 },
    });
    // APP_ROLE=api: this copy only adds jobs; a worker copy runs them (D-061).
    if (this.config.get('APP_ROLE', { infer: true }) !== 'api') {
      this.worker = new Worker(
        'dispatch',
        async (job: Job<{ bookingId?: string }>) => {
          const run = this.handlers[job.name as 'advance' | 'sweep'];
          if (run) await run(job.data);
        },
        { connection: connect(), concurrency: 8 },
      );
      this.worker.on('failed', (job, err) => {
        jobFailures.inc({ queue: 'dispatch' });
        this.logger.warn(`Dispatch job ${job?.name ?? '?'} failed: ${err.message}`);
      });
    }
    await this.queue.upsertJobScheduler('sweep', { every: SWEEP_MS }, { name: 'sweep' });
  }

  /** Look at a booking again at `at` (or now). Repeats for the same time run once. */
  async advanceAt(bookingId: string, at: Date = new Date()) {
    if (!this.queue) return;
    const delay = Math.max(0, at.getTime() - Date.now());
    await this.queue.add(
      'advance',
      { bookingId },
      { delay, jobId: `advance-${bookingId}-${at.getTime()}` },
    );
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
