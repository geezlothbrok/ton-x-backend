import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { BirthdaysService } from './birthdays.service.js';
import { CampaignRunner } from './campaign-runner.js';
import {
  BirthdaysController,
  CampaignsController,
  OccasionsController,
} from './campaigns.controller.js';
import { CampaignsService } from './campaigns.service.js';
import { OccasionsService } from './occasions.service.js';

/** Campaigns, the occasions calendar and birthday greetings (Spec §24, D-062). */
@Module({
  imports: [AccessModule, NotificationsModule],
  controllers: [OccasionsController, CampaignsController, BirthdaysController],
  providers: [OccasionsService, CampaignsService, BirthdaysService, CampaignRunner],
  exports: [OccasionsService],
})
export class CampaignsModule {}
