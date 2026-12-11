import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { draining } from '../common/draining.js';
import { PrismaService } from '../database/prisma.service.js';
import { REDIS } from '../redis/redis.module.js';
import { StorageService } from '../storage/storage.service.js';

export type CheckState = 'up' | 'down';

export interface Readiness {
  ok: boolean;
  /** Shutting down: finishing requests, taking no new ones. */
  draining?: true;
  checks: { database: CheckState; postgis: CheckState; redis: CheckState; storage: CheckState };
}

/** Each check must answer within this time, so a hung dependency can't hang the probe. */
export const CHECK_TIMEOUT_MS = 2_000;

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly storage: StorageService,
  ) {}

  /**
   * Can this instance serve traffic? Runs the checks (database, PostGIS, Redis, file
   * storage) in parallel. The reasons for a failure
   * go to the server log only; callers just see "up" or "down".
   */
  async readiness(): Promise<Readiness> {
    const [database, postgis, redis, storage] = await Promise.all([
      this.check('database', async () => {
        await this.prisma.$queryRaw`SELECT 1`;
      }),
      this.check('postgis', async () => {
        await this.prisma.$queryRaw`SELECT extensions.postgis_lib_version()`;
      }),
      this.check('redis', async () => {
        const reply: string = await this.redis.ping();
        if (reply !== 'PONG') throw new Error(`unexpected PING reply: ${reply}`);
      }),
      this.check('storage', () => this.storage.ping()),
    ]);
    return {
      ok: !draining.on && [database, postgis, redis, storage].every((c) => c === 'up'),
      ...(draining.on && { draining: true as const }),
      checks: { database, postgis, redis, storage },
    };
  }

  private async check(name: string, run: () => Promise<void>): Promise<CheckState> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer within ${CHECK_TIMEOUT_MS} ms`)),
        CHECK_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([run(), timeout]);
      return 'up';
    } catch (err) {
      // Connection-refused errors from the drivers often carry only a code, no message.
      const e = err as NodeJS.ErrnoException;
      this.logger.warn(`Readiness check "${name}" failed: ${e.message || e.code || e.name}`);
      return 'down';
    } finally {
      clearTimeout(timer);
    }
  }
}
