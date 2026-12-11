import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { DriverRenewalsController, RenewalsController } from './renewals.controller.js';
import { RenewalsService } from './renewals.service.js';

/** Renewed papers (D-047). Imported before ApprovalsModule so its routes match first. */
@Module({
  imports: [AuthModule, AccessModule],
  controllers: [DriverRenewalsController, RenewalsController],
  providers: [RenewalsService],
  exports: [RenewalsService],
})
export class RenewalsModule {}
