import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { PrismaService } from '../database/prisma.service.js';
import type { StorageService } from '../storage/storage.service.js';
import { CHECK_TIMEOUT_MS, HealthService } from './health.service.js';

function makeService(opts: {
  queryRaw?: (sql: TemplateStringsArray) => Promise<unknown>;
  ping?: () => Promise<string>;
  storagePing?: () => Promise<void>;
}) {
  const prisma = {
    $queryRaw: vi.fn(opts.queryRaw ?? (() => Promise.resolve([{ ok: 1 }]))),
  } as unknown as PrismaService;
  const redis = { ping: vi.fn(opts.ping ?? (() => Promise.resolve('PONG'))) } as unknown as Redis;
  const storage = {
    ping: vi.fn(opts.storagePing ?? (() => Promise.resolve())),
  } as unknown as StorageService;
  return new HealthService(prisma, redis, storage);
}

describe('HealthService.readiness', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('is ready when every check answers', async () => {
    await expect(makeService({}).readiness()).resolves.toEqual({
      ok: true,
      checks: { database: 'up', postgis: 'up', redis: 'up', storage: 'up' },
    });
  });

  it('reports the database down and logs the reason server-side only', async () => {
    const service = makeService({
      queryRaw: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
    });
    const result = await service.readiness();
    expect(result).toEqual({
      ok: false,
      checks: { database: 'down', postgis: 'down', redis: 'up', storage: 'up' },
    });
    expect(JSON.stringify(result)).not.toContain('ECONNREFUSED');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });

  it('reports PostGIS down when only the extension query fails', async () => {
    const service = makeService({
      queryRaw: (sql) =>
        sql.join('').includes('postgis')
          ? Promise.reject(new Error('function extensions.postgis_lib_version() does not exist'))
          : Promise.resolve([{ ok: 1 }]),
    });
    await expect(service.readiness()).resolves.toMatchObject({
      ok: false,
      checks: { database: 'up', postgis: 'down', redis: 'up', storage: 'up' },
    });
  });

  it('reports Redis down on an unexpected reply', async () => {
    const service = makeService({ ping: () => Promise.resolve('LOADING') });
    await expect(service.readiness()).resolves.toMatchObject({
      ok: false,
      checks: { redis: 'down' },
    });
  });

  it('does not hang when a dependency never answers', async () => {
    vi.useFakeTimers();
    const service = makeService({ ping: () => new Promise<string>(() => undefined) });
    const pending = service.readiness();
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);
    await expect(pending).resolves.toMatchObject({ ok: false, checks: { redis: 'down' } });
  });

  it('is not ready when file storage does not answer', async () => {
    const service = makeService({ storagePing: () => Promise.reject(new Error('refused')) });
    await expect(service.readiness()).resolves.toMatchObject({
      ok: false,
      checks: { database: 'up', redis: 'up', storage: 'down' },
    });
  });
});
