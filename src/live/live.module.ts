import { Module } from '@nestjs/common';
import { AdminAuthModule } from '../admin-auth/admin-auth.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { LiveListener } from './live.listener.js';
import { LiveServer } from './live.server.js';

/** The live channel (Phase 4 step 5, D-054): Socket.IO fed by database notifications. */
@Module({
  imports: [AuthModule, AdminAuthModule],
  providers: [LiveServer, LiveListener],
  exports: [LiveServer],
})
export class LiveModule {}
