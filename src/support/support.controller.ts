import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { AdminSupportService } from './admin-support.service.js';
import { TEXT_MAX } from './support.rules.js';
import {
  chatMessage,
  levelBody,
  replyBody,
  sendBody,
  statusBody,
  supportList,
  supportQuery,
  supportRequest,
  type ChatMessage,
  type SupportQuery,
} from './support.schemas.js';
import { SupportService } from './support.service.js';

type Detail = z.infer<typeof supportRequest>;

const owner = (auth: AppAuthContext) => ({ userId: auth.userId, app: auth.app });
const ID_NOTE = 'The request’s id, or the number people quote ("2001").';

/** Help → Support chat in the customer and driver apps (D-038). */
@ApiTags('support')
@AppAuth('customer', 'driver')
@Controller({ path: 'support/chat', version: '1' })
export class SupportChatController {
  constructor(private readonly support: SupportService) {}

  @Get()
  @ApiOperation({
    summary: 'This person’s support chat in this app, oldest first',
    description:
      'Starts with a greeting from support (`id: "welcome"`, not stored), then the newest 200 messages. The same thread every time: a closed request is reopened by the next message.',
  })
  @Returns(z.array(chatMessage))
  mine(@CurrentApp() auth: AppAuthContext): Promise<ChatMessage[]> {
    return this.support.chat(owner(auth));
  }

  @Post()
  @ApiOperation({
    summary: 'Send a message to support',
    description: `At most ${TEXT_MAX} characters. The request becomes Open for the team (and is reopened if it was closed).`,
  })
  @ApiBody({ schema: apiSchema(sendBody) })
  @ApiResponse({ status: 422, description: '`TEXT_NEEDED`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS` (10 a minute, 60 an hour)' })
  @Returns(chatMessage, 201)
  send(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(sendBody)) body: z.infer<typeof sendBody>,
  ): Promise<ChatMessage> {
    return this.support.send(owner(auth), body.text);
  }
}

/** The Support desk (ASupport, ATicket; D-038). */
@ApiTags('admin support')
@Controller({ path: 'admin/support', version: '1' })
export class AdminSupportController {
  constructor(private readonly desk: AdminSupportService) {}

  @Get()
  @RequirePermission('support.view')
  @ApiOperation({
    summary: 'Support requests with one status, with the count of each status',
    description:
      'Open: urgent first, then the longest waiting. Waiting for reply and Closed: the newest first.',
  })
  @ApiQuery({ name: 'status', required: false, enum: ['open', 'waiting', 'closed'] })
  @ApiQuery({ name: 'from', required: false, enum: ['all', 'customer', 'driver'] })
  @ApiQuery({ name: 'q', required: false, description: 'Number, name, trip or message words' })
  @ApiQuery({ name: 'limit', required: false, description: '1–200, 100 by default' })
  @ApiQuery({ name: 'offset', required: false })
  @Returns(supportList)
  list(@Query(new ZodPipe(supportQuery)) q: SupportQuery): Promise<z.infer<typeof supportList>> {
    return this.desk.list(q);
  }

  @Get(':id')
  @RequirePermission('support.view')
  @ApiOperation({ summary: 'One support request with its messages', description: ID_NOTE })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(supportRequest)
  one(@Param('id') id: string): Promise<Detail> {
    return this.desk.detail(id);
  }

  @Post(':id/messages')
  @HttpCode(200)
  @RequirePermission('support.change')
  @ApiOperation({
    summary: 'Reply; the request becomes Waiting for reply',
    description: `At most ${TEXT_MAX} characters. The person sees it in the app’s support chat and gets a \`support_reply\` notification.`,
  })
  @ApiBody({ schema: apiSchema(replyBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`CLOSED` (reopen it first)' })
  @ApiResponse({ status: 422, description: '`TEXT_NEEDED`' })
  @Returns(supportRequest)
  reply(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(replyBody)) body: z.infer<typeof replyBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.reply(auth.staff, id, body.text, client);
  }

  @Post(':id/status')
  @HttpCode(200)
  @RequirePermission('support.change')
  @ApiOperation({ summary: 'Close the request, or reopen it (it becomes Open)' })
  @ApiBody({ schema: apiSchema(statusBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY` (already closed, or already open)' })
  @Returns(supportRequest)
  status(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(statusBody)) body: z.infer<typeof statusBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.status(auth.staff, id, body.to, client);
  }

  @Put(':id/level')
  @RequirePermission('support.change')
  @ApiOperation({ summary: 'Mark urgent or normal' })
  @ApiBody({ schema: apiSchema(levelBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(supportRequest)
  level(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(levelBody)) body: z.infer<typeof levelBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.level(auth.staff, id, body.urgent, client);
  }
}
