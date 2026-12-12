import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { TEST_ENV } from './setup/test-env.js';

/** GET /metrics for Prometheus (D-115). */
describe('Metrics (e2e)', () => {
  let app: INestApplication<App>;
  const bearer = `Bearer ${TEST_ENV.METRICS_TOKEN}`;
  const read = () => request(app.getHttpServer()).get('/metrics').set('Authorization', bearer);

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers only Prometheus with the token', async () => {
    const server = app.getHttpServer();
    expect((await request(server).get('/metrics').expect(401)).body).toEqual({
      code: 'UNAUTHORIZED',
    });
    await request(server).get('/metrics').set('Authorization', `${bearer}x`).expect(401);
    await request(server).get('/metrics').set('Authorization', TEST_ENV.METRICS_TOKEN).expect(401);
    const res = await read().expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
  });

  it('reports the database, Redis, queues and sending outboxes', async () => {
    const { text } = await read().expect(200);
    expect(text).toMatch(/^tonx_db_up\{[^}]*\} 1$/m);
    expect(text).toMatch(/^tonx_redis_up\{[^}]*\} 1$/m);
    expect(text).toMatch(
      /^tonx_queue_jobs\{[^}]*queue="dispatch"[^}]*state="waiting"[^}]*\} \d+$/m,
    );
    expect(text).toMatch(/^tonx_outbox_waiting\{[^}]*outbox="sms"[^}]*\} \d+$/m);
    expect(text).toMatch(/^tonx_job_failures_total\{[^}]*queue="retention"[^}]*\} \d+$/m);
    expect(text).toMatch(/^process_resident_memory_bytes\{[^}]*service="tonx-api"[^}]*\} \d+/m);
  });

  it('times requests by route pattern, never by the ids in the address', async () => {
    const server = app.getHttpServer();
    await request(server).get('/api/v1/bookings/TX-77123').expect(401);
    await request(server).get('/api/v1/no-such-place/0244123456').expect(404);
    await request(server).get('/api/v1/health').expect(200);
    const { text } = await read().expect(200);
    expect(text).toMatch(
      /tonx_http_request_duration_seconds_count\{[^}]*route="\/api\/v1\/bookings\/:id"[^}]*status="401"[^}]*\} [1-9]/,
    );
    expect(text).toMatch(/route="unmatched"[^}]*status="404"/);
    expect(text).not.toContain('TX-77123');
    expect(text).not.toContain('0244123456');
    // Health checks and Prometheus' own reads are not timed.
    expect(text).not.toMatch(/route="[^"]*health/);
    expect(text).not.toMatch(/route="[^"]*metrics/);
  });
});
