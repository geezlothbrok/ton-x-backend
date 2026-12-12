import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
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
import { LogPushSender, NativePushSender, PushSender } from './push.js';
import { StaffMessagesService } from './staff-messages.service.js';

/**
 * Notifications (Phase 5 steps 2–3, D-056, D-057): the in-app lists, the outbox and delivery
 * log, push tokens, the push provider (Apple and Firebase, or the log stand-in) and staff
 * Messages.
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
    {
      provide: PushSender,
      inject: [ConfigService, LogPushSender],
      useFactory: (config: ConfigService<Env, true>, log: LogPushSender) =>
        config.get('PUSH_PROVIDER', { infer: true }) === 'native'
          ? new NativePushSender(config, log)
          : log,
    },
  ],
  exports: [NotificationsService, NotificationsQueue, DeliveryService, LogPushSender, PushSender],
})
export class NotificationsModule {}
