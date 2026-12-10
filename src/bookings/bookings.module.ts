import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { DispatchModule } from '../dispatch/dispatch.module.js';
import { PromosModule } from '../promos/promos.module.js';
import { QuotesModule } from '../quotes/quotes.module.js';
import { AdminBookingsController, BookingsController } from './bookings.controller.js';
import { BookingsService } from './bookings.service.js';

/** Bookings (Phase 4 step 2, D-050). */
@Module({
  imports: [AccessModule, AuthModule, QuotesModule, PromosModule, DispatchModule],
  controllers: [BookingsController, AdminBookingsController],
  providers: [BookingsService],
  exports: [BookingsService],
})
export class BookingsModule {}
