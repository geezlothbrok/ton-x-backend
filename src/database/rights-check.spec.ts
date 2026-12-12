import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import type { PrismaService } from './prisma.service.js';
import { DatabaseRightsCheck } from './rights-check.js';

const check = (nodeEnv: string, answer: () => Promise<unknown>) => {
  const query = vi.fn(answer);
  const prisma = { $queryRawUnsafe: query } as unknown as PrismaService;
  const config = { get: () => nodeEnv } as unknown as ConfigService<Env, true>;
  return { run: () => new DatabaseRightsCheck(prisma, config).onApplicationBootstrap(), query };
};

describe('DatabaseRightsCheck', () => {
  it('refuses to start in production as a superuser or the owner', async () => {
    await expect(
      check('production', () => Promise.resolve([{ super: true, owns: true }])).run(),
    ).rejects.toThrow(/superuser/);
    await expect(
      check('production', () => Promise.resolve([{ super: false, owns: true }])).run(),
    ).rejects.toThrow(/owner/);
  });

  it('starts as the restricted user, when the database is not up yet, and outside production', async () => {
    await expect(
      check('production', () => Promise.resolve([{ super: false, owns: false }])).run(),
    ).resolves.toBeUndefined();
    await expect(
      check('production', () => Promise.reject(new Error('down'))).run(),
    ).resolves.toBeUndefined();
    const dev = check('development', () => Promise.resolve([{ super: true, owns: true }]));
    await expect(dev.run()).resolves.toBeUndefined();
    expect(dev.query).not.toHaveBeenCalled();
  });
});
