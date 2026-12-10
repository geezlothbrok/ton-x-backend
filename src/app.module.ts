import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AdminAuthModule } from './admin-auth/admin-auth.module.js';
import { AuditModule } from './audit/audit.service.js';
import { AuthModule } from './auth/auth.module.js';
import { validateEnv } from './config/env.js';
import { CryptoModule } from './crypto/crypto.service.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { RateLimitModule } from './rate-limit/rate-limit.service.js';
import { RedisModule } from './redis/redis.module.js';
import { SmsModule } from './sms/sms.module.js';

/**
 * Root module. Each business domain (auth, users, vehicles, bookings, dispatch, trips, …)
 * becomes its own module under src/ and is imported here as it is built (Phase 3+).
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: validateEnv,
    }),
    DatabaseModule,
    RedisModule,
    CryptoModule,
    RateLimitModule,
    SmsModule,
    AuditModule,
    HealthModule,
    AuthModule,
    AdminAuthModule,
  ],
})
export class AppModule {}
