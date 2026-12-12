import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { DispatchModule } from '../dispatch/dispatch.module.js';
import { TrackingModule } from '../tracking/tracking.module.js';
import { LoadPhotosService } from './load-photos.service.js';
import { CustomerTripService } from './customer-trip.service.js';
import { TripEvidenceService } from './trip-evidence.service.js';
import { TripStepsService } from './trip-steps.service.js';
import {
  CustomerTripController,
  DriverTripController,
  TripPhotoController,
} from './trips.controller.js';

/**
 * The trip after a driver has the load (Phase 4 step 4, D-053): the D-006 steps checked
 * by the server, photos and proof of delivery, cash confirmed by both sides, ratings and
 * the chat. Bookings imports it for the admin "Unlock the PIN".
 */
@Module({
  imports: [AccessModule, AuthModule, DispatchModule, TrackingModule],
  controllers: [DriverTripController, TripPhotoController, CustomerTripController],
  providers: [TripStepsService, TripEvidenceService, CustomerTripService, LoadPhotosService],
  exports: [TripStepsService],
})
export class TripsModule {}
