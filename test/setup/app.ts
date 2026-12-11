import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { App } from 'supertest/types.js';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { GoogleKeySource } from '../../src/auth/google-id-token.js';
import { CryptoService } from '../../src/crypto/crypto.service.js';
import { PrismaService } from '../../src/database/prisma.service.js';
import { LogSmsSender } from '../../src/sms/sms.module.js';
import { StorageService } from '../../src/storage/storage.service.js';
import type { Redis } from 'ioredis';
import { REDIS } from '../../src/redis/redis.module.js';
import { FakeGoogleKeys } from './google.js';

/**
 * The whole API, set up exactly as main.ts does, plus handles tests need. Google's signing
 * keys never come from the network: `googleKeys` (test/setup/google.ts) or an empty set.
 */
export async function createTestApp(opts: { googleKeys?: GoogleKeySource } = {}) {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(GoogleKeySource)
    .useValue(opts.googleKeys ?? new FakeGoogleKeys([]))
    .compile();
  const app: INestApplication<App> = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  return {
    app,
    http: app.getHttpServer(),
    prisma: app.get(PrismaService),
    crypto: app.get(CryptoService),
    sms: app.get(LogSmsSender),
    storage: app.get(StorageService),
    redis: app.get<Redis>(REDIS),
  };
}
