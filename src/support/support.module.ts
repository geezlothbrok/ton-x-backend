import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AdminSupportService } from './admin-support.service.js';
import { AdminSupportController, SupportChatController } from './support.controller.js';
import { SupportService } from './support.service.js';

/**
 * Support chat (Phase 5, D-038): Help → Support chat in the customer and driver apps, and
 * the admin Support desk that answers it. Complaints are in ComplaintsModule.
 */
@Module({
  imports: [AccessModule, AuthModule],
  controllers: [SupportChatController, AdminSupportController],
  providers: [SupportService, AdminSupportService],
})
export class SupportModule {}
