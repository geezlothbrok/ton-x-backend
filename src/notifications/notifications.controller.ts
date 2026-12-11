import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema, okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { driverLinkOf, driverLinkParamsOf, iconOf, type Link } from './notification.rules.js';
import {
  customerNotificationView,
  driverNotificationView,
  messageBody,
  pushTokenBody,
  readBody,
  recipientsQuery,
  recipientsView,
  sentMessageView,
  type MessageBody,
  type PushTokenBody,
  type ReadBody,
} from './notifications.schemas.js';
import { NotificationsService } from './notifications.service.js';
import { StaffMessagesService } from './staff-messages.service.js';

type Ok = z.infer<typeof okResult>;

/** The customer app's notifications and push token (CNotifications; D-056). */
@ApiTags('customer notifications')
@AppAuth('customer')
@Controller({ path: 'customers/me', version: '1' })
export class CustomerNotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get('notifications')
  @ApiOperation({ summary: 'The newest 50 notifications of the last 90 days' })
  @Returns(customerNotificationView.array())
  async list(
    @CurrentApp() auth: AppAuthContext,
  ): Promise<z.infer<typeof customerNotificationView>[]> {
    const rows = await this.notifications.list(auth.userId, 'customer');
    return rows.map((n) => ({
      id: n.id,
      title: n.title,
      subtitle: n.body,
      icon: iconOf(n.icon),
      at: n.createdAt.toISOString(),
      read: n.readAt !== null,
      ...(n.link ? { link: n.link as unknown as Link } : {}),
    }));
  }

  @Post('notifications/:id/opened')
  @HttpCode(200)
  @ApiOperation({
    summary: 'The person tapped this notification on the phone (counted as a campaign open)',
    description: 'Only the first tap is kept; repeats are fine (D-075).',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(okResult)
  opened(@CurrentApp() auth: AppAuthContext, @Param('id') id: string): Promise<Ok> {
    return this.notifications.opened(auth.userId, 'customer', id);
  }

  @Post('notifications/read')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Mark notifications as read (the list was opened, or one was tapped)',
    description: 'With `ids`, only those; without, all of them (D-084).',
  })
  @ApiBody({ schema: apiSchema(readBody) })
  @Returns(okResult)
  read(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(readBody)) body: ReadBody,
  ): Promise<Ok> {
    return this.notifications.markRead(auth.userId, 'customer', body.ids);
  }

  @Put('push-token')
  @ApiOperation({ summary: 'This phone can get push notifications (until signed out)' })
  @ApiBody({ schema: apiSchema(pushTokenBody) })
  @Returns(okResult)
  saveToken(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(pushTokenBody)) body: PushTokenBody,
  ): Promise<Ok> {
    return this.notifications.saveToken(auth, body);
  }

  @Delete('push-token')
  @ApiOperation({ summary: 'Stop push notifications on this phone' })
  @Returns(okResult)
  removeToken(@CurrentApp() auth: AppAuthContext): Promise<Ok> {
    return this.notifications.removeToken(auth);
  }
}

/** The driver app's notifications and push token (DNotifications; D-056). */
@ApiTags('driver notifications')
@AppAuth('driver')
@Controller({ path: 'drivers/me', version: '1' })
export class DriverNotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get('notifications')
  @ApiOperation({ summary: 'The newest 50 notifications of the last 90 days' })
  @Returns(driverNotificationView.array())
  async list(
    @CurrentApp() auth: AppAuthContext,
  ): Promise<z.infer<typeof driverNotificationView>[]> {
    const rows = await this.notifications.list(auth.userId, 'driver');
    return rows.map((n) => ({
      id: n.id,
      icon: iconOf(n.icon),
      title: n.title,
      body: n.body,
      at: n.createdAt.toISOString(),
      read: n.readAt !== null,
      link: driverLinkOf(n.link),
      ...(driverLinkParamsOf(n.link) && { params: driverLinkParamsOf(n.link) }),
    }));
  }

  @Post('notifications/:id/opened')
  @HttpCode(200)
  @ApiOperation({
    summary: 'The person tapped this notification on the phone (counted as a campaign open)',
    description: 'Only the first tap is kept; repeats are fine (D-075).',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(okResult)
  opened(@CurrentApp() auth: AppAuthContext, @Param('id') id: string): Promise<Ok> {
    return this.notifications.opened(auth.userId, 'driver', id);
  }

  @Post('notifications/read')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Mark notifications as read (the list was opened, or one was tapped)',
    description: 'With `ids`, only those; without, all of them (D-084).',
  })
  @ApiBody({ schema: apiSchema(readBody) })
  @Returns(okResult)
  read(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(readBody)) body: ReadBody,
  ): Promise<Ok> {
    return this.notifications.markRead(auth.userId, 'driver', body.ids);
  }

  @Put('push-token')
  @ApiOperation({ summary: 'This phone can get push notifications (until signed out)' })
  @ApiBody({ schema: apiSchema(pushTokenBody) })
  @Returns(okResult)
  saveToken(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(pushTokenBody)) body: PushTokenBody,
  ): Promise<Ok> {
    return this.notifications.saveToken(auth, body);
  }

  @Delete('push-token')
  @ApiOperation({ summary: 'Stop push notifications on this phone' })
  @Returns(okResult)
  removeToken(@CurrentApp() auth: AppAuthContext): Promise<Ok> {
    return this.notifications.removeToken(auth);
  }
}

/** Messages to drivers and customers (AMessages; D-037, D-056). */
@ApiTags('admin messages')
@Controller({ path: 'admin/messages', version: '1' })
export class AdminMessagesController {
  constructor(private readonly messages: StaffMessagesService) {}

  @Get('recipients')
  @RequirePermission('messages.view')
  @ApiOperation({ summary: 'How many people each audience reaches, and the one person for `to`' })
  @ApiQuery({ name: 'to', required: false, description: 'A driver or customer id' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(recipientsView)
  recipients(
    @Query(new ZodPipe(recipientsQuery)) q: z.infer<typeof recipientsQuery>,
  ): Promise<z.infer<typeof recipientsView>> {
    return this.messages.recipients(q.to);
  }

  @Get()
  @RequirePermission('messages.view')
  @ApiOperation({ summary: 'Messages sent, newest first (50)' })
  @Returns(sentMessageView.array())
  list(): Promise<z.infer<typeof sentMessageView>[]> {
    return this.messages.list();
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('messages.send')
  @ApiOperation({
    summary: 'Send a message: app alert (push and the app list), text message, or both',
    description:
      'One notification per person, sent by the queue. Customers who turned text messages off get no text. Refused when many more people would get it than staff saw.',
  })
  @ApiBody({ schema: apiSchema(messageBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND` (the one person)' })
  @ApiResponse({ status: 409, description: '`COUNT_CHANGED` with `count`' })
  @ApiResponse({ status: 422, description: '`INVALID` with `field`' })
  @Returns(sentMessageView)
  send(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(messageBody)) body: MessageBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof sentMessageView>> {
    return this.messages.send(auth.staff, body, client);
  }
}
