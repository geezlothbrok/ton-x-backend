import { Global, Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AdminFeesService } from './admin-fees.service.js';
import { DriverMoneyService } from './driver-money.service.js';
import { FeesLedger } from './fees-ledger.service.js';
import { LateFeesService } from './late-fees.service.js';
import {
  AdminFeesController,
  AdminPaymentsController,
  DriverMoneyController,
} from './money.controller.js';
import { PaymentsService } from './payments.service.js';

/**
 * Money (Phase 5 step 1, D-055): weekly TON X fee statements, driver earnings and "I have
 * paid", and the admin Payments and Driver fees pages. Global: going online and deleting a
 * driver account check the fees through FeesLedger.
 */
@Global()
@Module({
  imports: [AccessModule, AuthModule],
  controllers: [DriverMoneyController, AdminPaymentsController, AdminFeesController],
  providers: [FeesLedger, DriverMoneyService, PaymentsService, AdminFeesService, LateFeesService],
  exports: [FeesLedger, DriverMoneyService, PaymentsService, AdminFeesService, LateFeesService],
})
export class MoneyModule {}
