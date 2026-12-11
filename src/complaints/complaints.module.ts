import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { DispatchModule } from '../dispatch/dispatch.module.js';
import {
  AdminComplaintCategoriesController,
  AdminComplaintsController,
  AdminReviewsController,
  AdminTruckFlagsController,
} from './admin-complaints.controller.js';
import { AdminComplaintsService } from './admin-complaints.service.js';
import { BlocksService } from './blocks.service.js';
import { ComplaintPhotosService } from './complaint-photos.service.js';
import {
  BlocksController,
  ComplaintPhotoController,
  ComplaintsController,
  ReviewReportsController,
} from './complaints.controller.js';
import { ComplaintsService } from './complaints.service.js';
import { ReviewsService } from './reviews.service.js';

/**
 * Complaints and safety (Phase 5 step 4, D-018, D-060): complaints in the phone apps and
 * the admin complaints desk, complaint photos, categories, review reports and moderation,
 * blocks between customers and drivers, and truck flags. Dispatch and the trip chat check
 * blocks through `blockedBetween`.
 */
@Module({
  imports: [AccessModule, AuthModule, DispatchModule],
  controllers: [
    ComplaintsController,
    ComplaintPhotoController,
    BlocksController,
    ReviewReportsController,
    AdminComplaintsController,
    AdminComplaintCategoriesController,
    AdminReviewsController,
    AdminTruckFlagsController,
  ],
  providers: [
    ComplaintsService,
    ComplaintPhotosService,
    AdminComplaintsService,
    BlocksService,
    ReviewsService,
  ],
})
export class ComplaintsModule {}
