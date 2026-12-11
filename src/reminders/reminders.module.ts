import { Module } from '@nestjs/common';
import { RenewalsModule } from '../renewals/renewals.module.js';
import { RemindersRunner } from './reminders.runner.js';

/** Automatic reminders to drivers: fees (D-086) and papers (D-087). Money is global. */
@Module({
  imports: [RenewalsModule],
  providers: [RemindersRunner],
})
export class RemindersModule {}
