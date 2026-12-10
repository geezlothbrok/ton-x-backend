import { Global, Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { DeliveryService } from './delivery.service.js';
import {
  AdminMessagesController,
  CustomerNotificationsController,
  DriverNotificationsController,
} from './notifications.controller.js';
import { NotificationsQueue } from './notifications.queue.js';
import { NotificationsService } from './notifications.service.js';
import { LogPushSender, PushSender } from './push.js';
import { StaffMessagesService } from './staff-messages.service.js';

/**
 * Notifications (Phase 5 step 2, D-056): the in-app lists, the outbox and delivery log, push
 * tokens, the push provider (a development stand-in until step 3) and staff Messages.
 * Global: trips, fees and staff tools save notifications through NotificationsService.
 */
@Global()
@Module({
  imports: [AccessModule, AuthModule],
  controllers: [
    CustomerNotificationsController,
    DriverNotificationsController,
    AdminMessagesController,
  ],
  providers: [
    NotificationsQueue,
    NotificationsService,
    DeliveryService,
    StaffMessagesService,
    LogPushSender,
    { provide: PushSender, useExisting: LogPushSender },
  ],
  exports: [NotificationsService, DeliveryService, LogPushSender, PushSender],
})
export class NotificationsModule {}
