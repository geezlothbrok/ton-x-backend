import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { LINK_SECONDS, StorageService } from './storage.service.js';

const settings: Record<string, unknown> = {
  STORAGE_BUCKET: 'test-bucket',
  STORAGE_CREATE_BUCKET: false,
  STORAGE_ENDPOINT: 'http://127.0.0.1:8333',
  STORAGE_REGION: 'us-east-1',
  STORAGE_FORCE_PATH_STYLE: true,
  STORAGE_ACCESS_KEY: 'test-access',
  STORAGE_SECRET_KEY: 'test-secret',
};
const config = { get: (k: string) => settings[k] } as unknown as ConfigService<Env, true>;

describe('StorageService.link', () => {
  afterEach(() => vi.useRealTimers());

  it('gives the same link within a minute, so a screen that asks every second keeps its picture', async () => {
    const storage = new StorageService(config);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T16:00:05Z'));
    const first = await storage.link('trips/a/b.jpg');
    vi.setSystemTime(new Date('2026-12-11T16:00:59Z'));
    expect(await storage.link('trips/a/b.jpg')).toBe(first);
    vi.setSystemTime(new Date('2026-12-11T16:01:00Z'));
    expect(await storage.link('trips/a/b.jpg')).not.toBe(first);
  });

  it('keeps every link working for at least LINK_SECONDS from when it is given', async () => {
    const storage = new StorageService(config);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T16:00:59Z'));
    const url = new URL(await storage.link('trips/a/b.jpg'));
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261211T160000Z');
    // Signed at 16:00:00, so it must last until at least 16:05:59.
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeGreaterThanOrEqual(LINK_SECONDS + 59);
  });
});
