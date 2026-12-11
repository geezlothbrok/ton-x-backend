import { Controller, Delete, Get, Header, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { z } from 'zod';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { publicTrackingView, trackingLinkView } from './tracking.schemas.js';
import { TrackingService } from './tracking.service.js';

/** The customer's tracking link (CShare "Live tracking link"). */
@ApiTags('trips')
@AppAuth('customer')
@Controller({ path: 'trips/:id/tracking-link', version: '1' })
export class TrackingLinkController {
  constructor(private readonly tracking: TrackingService) {}

  @Post()
  @HttpCode(200)
  @ApiOperation({
    summary: 'The trip’s public tracking link, made the first time (the same link after that)',
    description:
      'Anyone with the link sees the progress, the truck’s rough position once loaded, the time to the drop-off, and the driver’s first name and plate while under way. It ends an hour after delivery or a cancel (at most 72 hours after the pickup time), or when stopped.',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`TRIP_ENDED`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS` (10 new links an hour)' })
  @Returns(trackingLinkView)
  make(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof trackingLinkView>> {
    return this.tracking.make(auth.userId, id, client);
  }

  @Delete()
  @ApiOperation({ summary: 'Stop sharing: the link stops working at once' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(okResult)
  async stop(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<{ ok: true }> {
    await this.tracking.stop(auth.userId, id, client);
    return { ok: true };
  }
}

/** The public tracking page's data: no sign-in, found by the link's token. */
@ApiTags('tracking')
@Controller({ path: 'track', version: '1' })
export class PublicTrackingController {
  constructor(private readonly tracking: TrackingService) {}

  @Get(':token')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'A shared trip, for the person receiving the goods (no sign-in)',
    description:
      'Never phone numbers, the PIN, prices or the customer’s details. 60 views a minute per address.',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 410, description: '`LINK_ENDED` (stopped, or the trip ended)' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS` with `retryAfter`' })
  @Returns(publicTrackingView)
  view(
    @Param('token') token: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof publicTrackingView>> {
    return this.tracking.view(token, client.ip);
  }
}
