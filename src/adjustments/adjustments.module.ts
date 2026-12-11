import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { BookingsModule } from '../bookings/bookings.module.js';
import { AdminAdjustmentsController } from './adjustments.controller.js';
import { AdjustmentsService } from './adjustments.service.js';

/** Money changes on trips (ARefund; D-029, D-032). The trip page itself is BookingsModule's. */
@Module({
  imports: [AccessModule, BookingsModule],
  controllers: [AdminAdjustmentsController],
  providers: [AdjustmentsService],
})
export class AdjustmentsModule {}
