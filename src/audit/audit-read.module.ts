import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuditController } from './audit.controller.js';
import { AuditReadService } from './audit-read.service.js';

/** The dashboard's read-only view of the audit log (D-035). Writing is AuditModule's. */
@Module({
  imports: [AccessModule],
  controllers: [AuditController],
  providers: [AuditReadService],
})
export class AuditReadModule {}
