import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service.js';
import { DatabaseRightsCheck } from './rights-check.js';

/** Global so every feature module can inject PrismaService without importing this module. */
@Global()
@Module({
  providers: [PrismaService, DatabaseRightsCheck],
  exports: [PrismaService],
})
export class DatabaseModule {}
