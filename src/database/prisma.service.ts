import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Env } from '../config/env.js';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * The one database client for the whole API. Prisma 7 talks to PostgreSQL through the
 * `pg` driver adapter, which keeps a connection pool.
 *
 * It does not connect at start-up: the first query opens the pool. That way the API still
 * boots when the database is briefly down, and /health/ready reports it instead.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnApplicationShutdown {
  constructor(config: ConfigService<Env, true>) {
    super({
      adapter: new PrismaPg({
        connectionString: config.get('DATABASE_URL', { infer: true }),
        // Fail a request quickly instead of hanging when no connection can be made.
        connectionTimeoutMillis: 5_000,
        max: config.get('DB_POOL_MAX', { infer: true }),
        idleTimeoutMillis: 30_000,
        // A runaway query or a forgotten open transaction is stopped by the database (D-061).
        statement_timeout: config.get('DB_STATEMENT_TIMEOUT_MS', { infer: true }),
        idle_in_transaction_session_timeout: config.get('DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', {
          infer: true,
        }),
      }),
    });
  }

  /**
   * Last on shutdown: after HTTP has stopped and the workers have finished their jobs
   * (they close in `beforeApplicationShutdown`), so nothing in flight loses the database.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
