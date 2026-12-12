import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import type { NextFunction, Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';

/**
 * Prometheus metrics (Spec §23 K, D-115). One registry for the process. Labels never hold a
 * person, a phone number, an id or a token: routes are patterns, everything else is a
 * fixed list (queue names, outboxes, apps, statuses).
 */
export const registry = new Registry();
registry.setDefaultLabels({ service: 'tonx-api' });
// CPU, memory, event loop delay, garbage collection, open handles.
collectDefaultMetrics({ register: registry });

/** Latency buckets in seconds: most answers are well under a second. */
const BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export const httpDuration = new Histogram({
  name: 'tonx_http_request_duration_seconds',
  help: 'HTTP requests by method, route pattern and status, and how long they took.',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: BUCKETS,
  registers: [registry],
});

export const liveEventsSent = new Counter({
  name: 'tonx_live_events_sent_total',
  help: 'Changes sent on the live channel by this server, by event type.',
  labelNames: ['type'] as const,
  registers: [registry],
});

export const auditWriteFailures = new Counter({
  name: 'tonx_audit_write_failures_total',
  help: 'Audit records that could not be written (the change they belong to fails with them).',
  registers: [registry],
});

export const jobFailures = new Counter({
  name: 'tonx_job_failures_total',
  help: 'Background jobs that failed, by queue.',
  labelNames: ['queue'] as const,
  registers: [registry],
});

/** The background job queues (BullMQ names). */
export const QUEUES = ['dispatch', 'notifications', 'campaigns', 'reminders', 'retention'] as const;
// Start each queue at 0, so "failed in the last hour" reads 0 rather than nothing.
for (const queue of QUEUES) jobFailures.inc({ queue }, 0);

/** Gauges filled when Prometheus asks (`MetricsService`); defined here so the names are in one place. */
export const gauges = {
  dbConnections: new Gauge({
    name: 'tonx_db_connections',
    help: "This database's connections from the API's database user, by state.",
    labelNames: ['state'] as const,
    registers: [registry],
  }),
  dbSlowQueries: new Gauge({
    name: 'tonx_db_slow_queries',
    help: 'Queries from the API running longer than 1 second right now.',
    registers: [registry],
  }),
  dbUp: new Gauge({
    name: 'tonx_db_up',
    help: '1 when the database answered the last check.',
    registers: [registry],
  }),
  redisUp: new Gauge({
    name: 'tonx_redis_up',
    help: '1 when Redis answered the last check.',
    registers: [registry],
  }),
  redisLatency: new Gauge({
    name: 'tonx_redis_ping_seconds',
    help: 'How long Redis took to answer PING.',
    registers: [registry],
  }),
  queueJobs: new Gauge({
    name: 'tonx_queue_jobs',
    help: 'Background jobs by queue and state (waiting, active, delayed, failed).',
    labelNames: ['queue', 'state'] as const,
    registers: [registry],
  }),
  outboxWaiting: new Gauge({
    name: 'tonx_outbox_waiting',
    help: 'Push, texts and emails waiting to be sent.',
    labelNames: ['outbox'] as const,
    registers: [registry],
  }),
  outboxFailedHour: new Gauge({
    name: 'tonx_outbox_failed_last_hour',
    help: 'Push, texts and emails that gave up in the last hour.',
    labelNames: ['outbox'] as const,
    registers: [registry],
  }),
  liveConnections: new Gauge({
    name: 'tonx_live_connections',
    help: 'Live channel connections open on this server.',
    registers: [registry],
  }),
};

/** Paths that are not worth timing: the load balancer's checks and Prometheus itself. */
const NOT_TIMED = /^\/(api\/(v\d+\/)?)?(health|metrics)\b/;

/**
 * Times every request when it ends. Requests no route matched are counted under one
 * "unmatched" label, so scanners trying random addresses cannot create endless series.
 */
export function httpMetricsMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const end = httpDuration.startTimer();
    res.on('finish', () => {
      const matched = (req as unknown as { route?: { path?: unknown } }).route?.path;
      // Unknown addresses (no route, or the framework's catch-all) share one label.
      const route =
        typeof matched === 'string' && !matched.includes('*')
          ? `${req.baseUrl}${matched}`
          : 'unmatched';
      if (NOT_TIMED.test(req.originalUrl)) return;
      end({ method: req.method, route, status: String(res.statusCode) });
    });
    next();
  };
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * GET /metrics for Prometheus. With METRICS_TOKEN set, only `Authorization: Bearer <token>`
 * is answered; production refuses to start without one (config/env.ts). Without a token
 * (development) anyone who can reach the port may read it; it holds no personal details.
 */
export function metricsEndpoint(token: string | undefined, refresh: () => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.path !== '/metrics' || req.method !== 'GET') return next();
    if (token && !same(req.get('authorization') ?? '', `Bearer ${token}`)) {
      res.status(401).json({ code: 'UNAUTHORIZED' });
      return;
    }
    try {
      await refresh();
      res.set('Content-Type', registry.contentType);
      res.send(await registry.metrics());
    } catch (e) {
      next(e);
    }
  };
}
