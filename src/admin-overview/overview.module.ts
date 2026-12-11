import { Module } from '@nestjs/common';
import { AdminAuthModule } from '../admin-auth/admin-auth.module.js';
import { AdminOverviewController } from './overview.controller.js';
import { OverviewService } from './overview.service.js';

/** Admin overview "Today" (D-028). Payments come from MoneyModule (global). */
@Module({
  imports: [AdminAuthModule],
  controllers: [AdminOverviewController],
  providers: [OverviewService],
})
export class AdminOverviewModule {}
