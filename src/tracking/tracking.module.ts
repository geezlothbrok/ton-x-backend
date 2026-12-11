import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PublicTrackingController, TrackingLinkController } from './tracking.controller.js';
import { TrackingService } from './tracking.service.js';

/** The receiver's public tracking link (CShare, D-053 follow-up). Trips use it for the text. */
@Module({
  imports: [AuthModule],
  controllers: [TrackingLinkController, PublicTrackingController],
  providers: [TrackingService],
  exports: [TrackingService],
})
export class TrackingModule {}
