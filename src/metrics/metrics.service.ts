import { Global, Inject, Injectable, Module } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { PrismaService } from '../database/prisma.service.js';
import { LiveModule } from '../live/live.module.js';
import { LiveServer } from '../live/live.server.js';
import { REDIS } from '../redis/redis.module.js';
import { gauges, QUEUES } from './metrics.js';

/** The BullMQ queues (default key prefix "bull"). */

/** Asked at most this often, however many scrapers there are. */
const REFRESH_MS = 5_000;

/**
 * Fills the gauges when Prometheus asks (D-115): database connections and slow queries
 * (from PostgreSQL's own view, so every API copy is counted), Redis, the job queues, the
 * push, text and email outboxes, and this server's live connections. Each part on its own:
 * one that fails is reported as down or left out, and never stops the rest.
 */
@Injectable()
export class MetricsService {
  private last = 0;
  private running: Promise<void> | undefined;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly live: LiveServer,
  ) {}

  refresh(): Promise<void> {
    if (Date.now() - this.last < REFRESH_MS) return Promise.resolve();
    this.running ??= this.collect().finally(() => {
      this.last = Date.now();
      this.running = undefined;
    });
    return this.running;
  }

  private async collect() {
    gauges.liveConnections.set(this.live.connectionCount());
    await Promise.all([this.database(), this.redisAndQueues()]);
  }

  private async database() {
    try {
      // One query at a time: they share the pool with real work.
      const conns = await this.prisma.$queryRaw<{ state: string; n: number }[]>`
        SELECT coalesce(state, 'unknown') AS state, count(*)::int AS n,
               count(*) FILTER (WHERE state = 'active'
                 AND now() - query_start > interval '1 second')::int AS slow
        FROM pg_stat_activity
        WHERE datname = current_database() AND usename = current_user
          AND pid <> pg_backend_pid()
        GROUP BY 1`;
      gauges.dbConnections.reset();
      let slow = 0;
      for (const c of conns as { state: string; n: number; slow: number }[]) {
        gauges.dbConnections.set({ state: c.state }, c.n);
        slow += c.slow;
      }
      gauges.dbSlowQueries.set(slow);

      const outboxes = await this.prisma.$queryRaw<
        { outbox: string; waiting: number; failed: number }[]
      >`
        SELECT channel::text AS outbox,
               count(*) FILTER (WHERE status IN ('queued', 'sending'))::int AS waiting,
               count(*) FILTER (WHERE status = 'failed'
                 AND updated_at > now() - interval '1 hour')::int AS failed
        FROM notification_deliveries
        WHERE status IN ('queued', 'sending', 'failed')
        GROUP BY channel
        UNION ALL
        SELECT 'email',
               count(*) FILTER (WHERE status IN ('queued', 'sending'))::int,
               count(*) FILTER (WHERE status = 'failed'
                 AND updated_at > now() - interval '1 hour')::int
        FROM email_outbox
        WHERE status IN ('queued', 'sending', 'failed')`;
      for (const name of ['push', 'sms', 'email']) {
        const o = outboxes.find((x) => x.outbox === name);
        gauges.outboxWaiting.set({ outbox: name }, o?.waiting ?? 0);
        gauges.outboxFailedHour.set({ outbox: name }, o?.failed ?? 0);
      }
      gauges.dbUp.set(1);
    } catch {
      gauges.dbUp.set(0);
    }
  }

  private async redisAndQueues() {
    try {
      const started = process.hrtime.bigint();
      await this.redis.ping();
      gauges.redisLatency.set(Number(process.hrtime.bigint() - started) / 1e9);
      const p = this.redis.pipeline();
      for (const q of QUEUES) {
        p.llen(`bull:${q}:wait`);
        p.zcard(`bull:${q}:prioritized`);
        p.llen(`bull:${q}:active`);
        p.zcard(`bull:${q}:delayed`);
        p.zcard(`bull:${q}:failed`);
      }
      const out = (await p.exec()) ?? [];
      const n = (i: number) => Number(out[i]?.[1] ?? 0);
      QUEUES.forEach((q, k) => {
        const i = k * 5;
        gauges.queueJobs.set({ queue: q, state: 'waiting' }, n(i) + n(i + 1));
        gauges.queueJobs.set({ queue: q, state: 'active' }, n(i + 2));
        gauges.queueJobs.set({ queue: q, state: 'delayed' }, n(i + 3));
        gauges.queueJobs.set({ queue: q, state: 'failed' }, n(i + 4));
      });
      gauges.redisUp.set(1);
    } catch {
      gauges.redisUp.set(0);
    }
  }
}

@Global()
@Module({ imports: [LiveModule], providers: [MetricsService], exports: [MetricsService] })
export class MetricsModule {}
