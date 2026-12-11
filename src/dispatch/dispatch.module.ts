import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import {
  AdminLiveController,
  CustomerTripsController,
  DrivingController,
} from './dispatch.controller.js';
import { DispatchQueue } from './dispatch.queue.js';
import { DispatchService } from './dispatch.service.js';
import { DriverLoadsService } from './driver-loads.service.js';
import { PresenceService } from './presence.service.js';
import { DispatchViews } from './views.service.js';

/**
 * Dispatch (Phase 4 step 3, D-051): drivers online and their checked positions, offering a
 * load to one driver at a time, accepting, later loads, and the admin live map. Bookings
 * imports it to start searches and for the admin assign routes.
 */
@Module({
  imports: [AccessModule, AuthModule],
  controllers: [DrivingController, CustomerTripsController, AdminLiveController],
  providers: [DispatchQueue, DispatchService, PresenceService, DispatchViews, DriverLoadsService],
  exports: [DispatchService, DispatchViews, PresenceService],
})
export class DispatchModule {}
