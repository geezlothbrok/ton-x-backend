import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { Env } from '../config/env.js';

/** Injection token for the shared Redis client: `@Inject(REDIS) redis: Redis`. */
export const REDIS = Symbol('REDIS');

/**
 * Shared Redis connection for caching, rate limits and short-lived codes. (BullMQ job
 * queues will open their own connections later, because they need different settings.)
 */
function createRedis(config: ConfigService<Env, true>): Redis {
  const logger = new Logger('Redis');
  const redis = new Redis(config.get('REDIS_URL', { infer: true }), {
    connectTimeout: 5_000,
    // Give up on a command after two reconnect attempts rather than queueing it forever.
    maxRetriesPerRequest: 2,
  });
  // Without a listener ioredis prints every reconnect failure as an unhandled error.
  redis.on('error', (err: NodeJS.ErrnoException) =>
    logger.warn(`Redis connection problem: ${err.message || err.code || err.name}`),
  );
  return redis;
}

@Injectable()
class RedisCloser implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.redis.status === 'end') return;
    await this.redis.quit().catch(() => this.redis.disconnect());
  }
}

@Global()
@Module({
  providers: [{ provide: REDIS, inject: [ConfigService], useFactory: createRedis }, RedisCloser],
  exports: [REDIS],
})
export class RedisModule {}
