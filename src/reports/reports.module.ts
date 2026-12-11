import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AdminReportsController } from './reports.controller.js';
import { ReportsService } from './reports.service.js';

/** Admin Reports (D-037). */
@Module({
  imports: [AccessModule],
  controllers: [AdminReportsController],
  providers: [ReportsService],
})
export class ReportsModule {}
