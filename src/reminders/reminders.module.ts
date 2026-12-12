import { Module } from '@nestjs/common';
import { RenewalsModule } from '../renewals/renewals.module.js';
import { PickupReminders } from './pickup-reminders.js';
import { RemindersRunner } from './reminders.runner.js';

/**
 * Automatic reminders: drivers' fees (D-086) and papers (D-087), customers' later pickups
 * (D-098). Money and notifications are global.
 */
@Module({
  imports: [RenewalsModule],
  providers: [RemindersRunner, PickupReminders],
  exports: [PickupReminders],
})
export class RemindersModule {}
