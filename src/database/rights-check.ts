import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { tooPowerful } from './app-user.js';
import { PrismaService } from './prisma.service.js';

/**
 * Production only (D-104): the API must connect as its own restricted user, not as the
 * owner or a superuser, who could switch off the audit log's guard. It refuses to start
 * otherwise. When the database cannot be reached yet, start-up goes on (readiness reports
 * it) and the check runs again on the next start.
 */
@Injectable()
export class DatabaseRightsCheck implements OnApplicationBootstrap {
  private readonly logger = new Logger('Database');

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async onApplicationBootstrap() {
    if (this.config.get('NODE_ENV', { infer: true }) !== 'production') return;
    const why = await tooPowerful((sql) => this.prisma.$queryRawUnsafe(sql)).catch((e: Error) => {
      this.logger.warn(`Could not check the database user's rights: ${e.message}`);
      return null;
    });
    if (why)
      throw new Error(
        `DATABASE_URL connects as a ${why === 'superuser' ? 'superuser' : 'owner of the tables'}: production needs the API's own user (pnpm db:grants, D-104)`,
      );
  }
}
