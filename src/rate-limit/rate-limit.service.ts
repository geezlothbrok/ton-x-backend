import { Global, Inject, Injectable, Module } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS } from '../redis/redis.module.js';

// Count one hit; start the window on the first. Returns [count, seconds left].
const HIT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return { n, redis.call('TTL', KEYS[1]) }
`;

export interface HitResult {
  allowed: boolean;
  /** Seconds until the window resets. */
  retryAfterSec: number;
}

/**
 * Fixed-window counters and locks in Redis, shared by every API instance. If Redis is down
 * these calls throw, and sign-in refuses rather than running without limits.
 */
@Injectable()
export class RateLimitService {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async hit(key: string, limit: number, windowSec: number): Promise<HitResult> {
    const [count, ttl] = (await this.redis.eval(HIT, 1, `rl:${key}`, windowSec)) as [
      number,
      number,
    ];
    return { allowed: count <= limit, retryAfterSec: Math.max(ttl, 1) };
  }

  /** Locks `key` for `ms` (keeps an existing lock). Returns when the lock ends. */
  async lock(key: string, ms: number): Promise<Date> {
    await this.redis.set(`lock:${key}`, '1', 'PX', ms, 'NX');
    return (await this.lockedUntil(key)) ?? new Date(Date.now() + ms);
  }

  async lockedUntil(key: string): Promise<Date | null> {
    const left = await this.redis.pttl(`lock:${key}`);
    return left > 0 ? new Date(Date.now() + left) : null;
  }

  async clear(key: string): Promise<void> {
    await this.redis.del(`rl:${key}`, `lock:${key}`);
  }
}

@Global()
@Module({ providers: [RateLimitService], exports: [RateLimitService] })
export class RateLimitModule {}
