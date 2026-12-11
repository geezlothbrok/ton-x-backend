import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiError } from '../common/api-error.js';
import { apiSchema, okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { latLng } from '../maps/geo.js';
import { DispatchService } from './dispatch.service.js';
import {
  aheadLoadView,
  customerTripView,
  driverCancelBody,
  driverStatusView,
  driverTripView,
  locationBody,
  locationResult,
  liveFleetView,
  nearbyQuery,
  nearbyTruckView,
  offerView,
  onlineBody,
  type DriverCancelBody,
  type LocationBody,
  type OnlineBody,
} from './dispatch.schemas.js';
import { DriverLoadsService } from './driver-loads.service.js';
import { PresenceService } from './presence.service.js';
import { DispatchViews } from './views.service.js';

type Ok = z.infer<typeof okResult>;

/** The driver app's home and loads (DOffline, DOnline, DRequest, DToPickup, DTripsAhead). */
@ApiTags('driving')
@AppAuth('driver')
@Controller({ version: '1' })
export class DrivingController {
  constructor(
    private readonly presence: PresenceService,
    private readonly dispatch: DispatchService,
    private readonly views: DispatchViews,
    private readonly loads: DriverLoadsService,
  ) {}

  @Get('drivers/me/status')
  @ApiOperation({ summary: 'Online or not, money kept today, area and busy areas' })
  @Returns(driverStatusView)
  status(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof driverStatusView>> {
    return this.presence.status(auth.userId);
  }

  @Post('drivers/me/online')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Go online with the phone position',
    description:
      'Only approved, unblocked drivers with a truck and papers in date. The position is checked like every other (D-051).',
  })
  @ApiBody({ schema: apiSchema(onlineBody) })
  @ApiResponse({
    status: 402,
    description: '`FEES_OVERDUE` with `amount`, `dueOn`: TON X fees late (D-055)',
  })
  @ApiResponse({ status: 403, description: '`NOT_APPROVED`, `BLOCKED` with `reason`, `until`' })
  @ApiResponse({ status: 409, description: '`PAPERS_ENDED` with `papers`, `NO_TRUCK`' })
  @ApiResponse({ status: 422, description: '`POSITION_NEEDED` with `why`' })
  @Returns(driverStatusView)
  online(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(onlineBody)) body: OnlineBody,
  ): Promise<z.infer<typeof driverStatusView>> {
    return this.presence.goOnline(auth.userId, body.position);
  }

  @Post('drivers/me/offline')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Go offline (an open offer is skipped; the position is forgotten)',
  })
  @ApiResponse({ status: 409, description: '`ON_TRIP`' })
  @Returns(driverStatusView)
  offline(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof driverStatusView>> {
    return this.presence.goOffline(auth.userId);
  }

  @Post('drivers/me/location')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Positions while online (about one a minute; every few seconds on a trip)',
    description:
      'Each point is checked: precise enough, not from the future or too old, inside Ghana, newer than the last, and no faster than a truck can drive. Refused points are counted, not stored.',
  })
  @ApiBody({ schema: apiSchema(locationBody) })
  @ApiResponse({ status: 409, description: '`NOT_ONLINE`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS`' })
  @Returns(locationResult)
  location(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(locationBody)) body: LocationBody,
  ): Promise<z.infer<typeof locationResult>> {
    return this.presence.report(auth.userId, body.points);
  }

  @Get('drivers/me/offer')
  @ApiOperation({ summary: 'The load offered to this driver now (20 seconds), or null' })
  @Returns(offerView.nullable())
  offer(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof offerView> | null> {
    return this.views.offer(auth.userId);
  }

  @Post('offers/:id/accept')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Accept an offer; only one driver can win a load',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({
    status: 409,
    description: '`OFFER_ENDED`, `NOT_ELIGIBLE` with `reason`, `DRIVER_BUSY`',
  })
  @Returns(driverTripView)
  async accept(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof driverTripView>> {
    await this.dispatch.accept(auth.userId, id, client);
    const trip = await this.views.driverTrip(auth.userId);
    if (!trip) throw apiError(409, 'OFFER_ENDED');
    return trip;
  }

  @Post('offers/:id/skip')
  @HttpCode(200)
  @ApiOperation({ summary: 'Skip an offer; the next driver is asked at once' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(okResult)
  async skip(@CurrentApp() auth: AppAuthContext, @Param('id') id: string): Promise<Ok> {
    await this.dispatch.skip(auth.userId, id);
    return { ok: true };
  }

  @Get('drivers/me/trip')
  @ApiOperation({
    summary: 'The trip this driver is on now (or starting within the hour), or null',
  })
  @Returns(driverTripView.nullable())
  trip(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof driverTripView> | null> {
    return this.views.driverTrip(auth.userId);
  }

  @Post('drivers/me/trip/cancel')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Cancel before reaching the pickup; the load is offered to others at the same price',
  })
  @ApiBody({ schema: apiSchema(driverCancelBody) })
  @ApiResponse({ status: 409, description: '`NO_TRIP`, `WRONG_STATE`' })
  @Returns(okResult)
  async cancel(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(driverCancelBody)) body: DriverCancelBody,
    @Client() client: ClientInfo,
  ): Promise<Ok> {
    await this.loads.cancel(auth.userId, body.reason, client);
    return { ok: true };
  }

  @Post('drivers/me/trip/next/cancel')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Give back the next load taken while finishing a trip (D-092); it is offered to others at the same price',
  })
  @ApiBody({ schema: apiSchema(driverCancelBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`' })
  @Returns(okResult)
  async cancelNext(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(driverCancelBody)) body: DriverCancelBody,
    @Client() client: ClientInfo,
  ): Promise<Ok> {
    await this.loads.cancel(auth.userId, body.reason, client, 'next');
    return { ok: true };
  }

  @Get('drivers/me/later-loads')
  @ApiOperation({
    summary: 'Loads booked for later that this truck can take, and the ones this driver took',
  })
  @Returns(z.array(aheadLoadView))
  laterLoads(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof aheadLoadView>[]> {
    return this.views.laterLoads(auth.userId);
  }

  @Post('drivers/me/later-loads/:id/take')
  @HttpCode(200)
  @ApiOperation({ summary: 'Take a later load; loads must be 3 hours apart' })
  @ApiResponse({ status: 403, description: '`NOT_APPROVED`' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({
    status: 409,
    description: '`LOAD_TAKEN`, `WRONG_TRUCK`, `NOT_ELIGIBLE`, `TIME_CLASH`',
  })
  @Returns(aheadLoadView)
  async take(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof aheadLoadView>> {
    await this.loads.take(auth.userId, id, client);
    const mine = (await this.views.laterLoads(auth.userId)).find((l) => l.id === id);
    if (!mine) throw apiError(409, 'LOAD_TAKEN');
    return mine;
  }

  @Post('drivers/me/later-loads/:id/drop')
  @HttpCode(200)
  @ApiOperation({ summary: 'Give a later load back, up to an hour before pickup' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`, `TOO_LATE`' })
  @Returns(okResult)
  async drop(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<Ok> {
    await this.loads.drop(auth.userId, id, client);
    return { ok: true };
  }
}

/** The customer app's map and trip on the way to the pickup (CHome, COnWay). */
@ApiTags('trips')
@AppAuth('customer')
@Controller({ version: '1' })
export class CustomerTripsController {
  constructor(private readonly views: DispatchViews) {}

  @Get('trucks/nearby')
  @ApiOperation({
    summary: 'Free trucks within 10 km, blurred to about 100 m, with ids that change each time',
  })
  @ApiQuery({ name: 'lat', type: Number })
  @ApiQuery({ name: 'lng', type: Number })
  @Returns(z.array(nearbyTruckView))
  async nearby(
    @Query(new ZodPipe(nearbyQuery)) q: z.infer<typeof nearbyQuery>,
  ): Promise<z.infer<typeof nearbyTruckView>[]> {
    // Outside Ghana there is nothing to show (and nothing to look up).
    const at = latLng.safeParse({ latitude: q.lat, longitude: q.lng });
    return at.success ? this.views.nearbyTrucks(at.data) : [];
  }

  @Get('trips/:id')
  @ApiOperation({ summary: 'A trip with its driver, truck, loading PIN and where the truck is' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND` (also before a driver has it)' })
  @Returns(customerTripView)
  trip(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
  ): Promise<z.infer<typeof customerTripView>> {
    return this.views.customerTrip(auth.userId, id);
  }
}

/** The admin live map (ALive). */
@ApiTags('admin live')
@Controller({ path: 'admin/live', version: '1' })
export class AdminLiveController {
  constructor(private readonly views: DispatchViews) {}

  @Get('trucks')
  @RequirePermission('live.view')
  @ApiOperation({ summary: 'Every truck online, its trip and the check of its last position' })
  @Returns(liveFleetView)
  trucks(): Promise<z.infer<typeof liveFleetView>> {
    return this.views.liveTrucks();
  }
}
