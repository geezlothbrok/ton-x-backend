import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { DispatchModule } from '../dispatch/dispatch.module.js';
import { PromosModule } from '../promos/promos.module.js';
import { QuotesModule } from '../quotes/quotes.module.js';
import { AdminBookingsController, BookingsController } from './bookings.controller.js';
import { BookingsService } from './bookings.service.js';
import { AdminPlacesController } from './admin-places.controller.js';
import { StaffBookingsService } from './staff-bookings.service.js';

/** Bookings (Phase 4 step 2, D-050), and staff booking for a caller (D-040). */
@Module({
  imports: [AccessModule, AuthModule, QuotesModule, PromosModule, DispatchModule],
  controllers: [BookingsController, AdminBookingsController, AdminPlacesController],
  providers: [BookingsService, StaffBookingsService],
  exports: [BookingsService],
})
export class BookingsModule {}
