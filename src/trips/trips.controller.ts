import { Body, Controller, Get, Headers, HttpCode, Param, Post, Put, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiError } from '../common/api-error.js';
import { apiSchema, okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { driverTripView } from '../dispatch/dispatch.schemas.js';
import { DispatchViews } from '../dispatch/views.service.js';
import { MAX_PHOTO_BYTES, readPhoto } from '../storage/photo.js';
import { CustomerTripService } from './customer-trip.service.js';
import { LoadPhotosService, MAX_LOAD_PHOTOS } from './load-photos.service.js';
import { TripEvidenceService } from './trip-evidence.service.js';
import { TripStepsService } from './trip-steps.service.js';
import {
  arriveBody,
  customerChatMessage,
  customerRatingBody,
  deliverBody,
  driverChatMessage,
  driverRatingBody,
  evidenceInfo,
  evidenceLink,
  loadIssueBody,
  messageBody,
  noPayBody,
  pastTripView,
  ratingResult,
  shareBody,
  startBody,
  stepMeta,
  type ArriveBody,
  type CustomerRatingBody,
  type DeliverBody,
  type DriverRatingBody,
  type EvidenceInfo,
  type LoadIssueBody,
  type MessageBody,
  type NoPayBody,
  type ShareBody,
  type StartBody,
  type StepMeta,
} from './trip.schemas.js';

type Ok = z.infer<typeof okResult>;
type DriverTrip = z.infer<typeof driverTripView>;

const STEP_NOTE =
  'Carries `opId` (a repeat is answered with the trip, nothing is done twice), `at`, `queued` and the phone position (checked, never trusted). Sent later from the phone (`queued`), a step keeps its time and is flagged for support rather than refused for distance or PIN (D-025, D-053).';

/** The driver's trip steps after accepting (DToPickup … DRate), Phase 4 step 4 (D-053). */
@ApiTags('driving')
@AppAuth('driver')
@Controller({ path: 'drivers/me', version: '1' })
export class DriverTripController {
  constructor(
    private readonly steps: TripStepsService,
    private readonly evidence: TripEvidenceService,
    private readonly talk: CustomerTripService,
    private readonly views: DispatchViews,
  ) {}

  /** The trip after a step; a step can only end on a trip the driver still has. */
  private async tripNow(driverId: string): Promise<DriverTrip> {
    const trip = await this.views.driverTrip(driverId);
    if (!trip) throw apiError(409, 'NO_TRIP');
    return trip;
  }

  @Post('trip/arrive')
  @HttpCode(200)
  @ApiOperation({
    summary: 'At the pickup or the drop-off: within 150 m of the pin',
    description: `\`force\`: "The pin is in the wrong place, I am here", accepted and shown to support. ${STEP_NOTE}`,
  })
  @ApiBody({ schema: apiSchema(arriveBody) })
  @ApiResponse({
    status: 409,
    description: '`NOT_THERE` with `metresAway`, `WRONG_STATE`, `NO_TRIP`',
  })
  @ApiResponse({ status: 422, description: '`POSITION_NEEDED` (no believable position)' })
  @Returns(driverTripView)
  async arrive(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(arriveBody)) body: ArriveBody,
  ): Promise<DriverTrip> {
    await this.steps.arrive(auth.userId, body);
    return this.tripNow(auth.userId);
  }

  @Post('trip/start')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Start the trip with the customer’s PIN and two or more loading photos',
    description: `Three wrong PINs lock it until support unlocks it. ${STEP_NOTE}`,
  })
  @ApiBody({ schema: apiSchema(startBody) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`, `NO_TRIP`' })
  @ApiResponse({
    status: 422,
    description: '`PIN_WRONG` with `triesLeft`, `PHOTOS_MISSING`, `PHOTO_CHANGED`',
  })
  @ApiResponse({ status: 423, description: '`PIN_LOCKED`' })
  @Returns(driverTripView)
  async start(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(startBody)) body: StartBody,
  ): Promise<DriverTrip> {
    await this.steps.start(auth.userId, body);
    return this.tripNow(auth.userId);
  }

  @Post('trip/deliver')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Proof of delivery: who took the goods, the photo and their signature',
    description: STEP_NOTE,
  })
  @ApiBody({ schema: apiSchema(deliverBody) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`, `NO_TRIP`' })
  @ApiResponse({ status: 422, description: '`PHOTOS_MISSING`, `PHOTO_CHANGED`' })
  @Returns(driverTripView)
  async deliver(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(deliverBody)) body: DeliverBody,
  ): Promise<DriverTrip> {
    await this.steps.deliver(auth.userId, body);
    return this.tripNow(auth.userId);
  }

  @Post('trip/cash')
  @HttpCode(200)
  @ApiOperation({ summary: '"I have the cash": the trip is completed', description: STEP_NOTE })
  @ApiBody({ schema: apiSchema(stepMeta) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`, `NO_TRIP`' })
  @Returns(driverTripView)
  async cash(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(stepMeta)) body: StepMeta,
    @Client() client: ClientInfo,
  ): Promise<DriverTrip> {
    await this.steps.cash(auth.userId, body, client);
    return this.tripNow(auth.userId);
  }

  @Post('trip/no-pay')
  @HttpCode(200)
  @ApiOperation({ summary: 'The customer has not paid: support calls both sides' })
  @ApiBody({ schema: apiSchema(noPayBody) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`' })
  @Returns(okResult)
  async noPay(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(noPayBody)) body: NoPayBody,
  ): Promise<Ok> {
    await this.steps.noPay(auth.userId, body);
    return { ok: true };
  }

  @Post('trip/load-issue')
  @HttpCode(200)
  @ApiOperation({ summary: 'The load is not as booked: support calls both sides' })
  @ApiBody({ schema: apiSchema(loadIssueBody) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`' })
  @Returns(okResult)
  async loadIssue(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(loadIssueBody)) body: LoadIssueBody,
  ): Promise<Ok> {
    await this.steps.loadIssue(auth.userId, body);
    return { ok: true };
  }

  @Post('trip/rating')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Rate the customer (completed trips, once); the trip leaves the phone',
  })
  @ApiBody({ schema: apiSchema(driverRatingBody) })
  @ApiResponse({ status: 409, description: '`ALREADY_RATED`, `WRONG_STATE`' })
  @ApiResponse({ status: 422, description: '`BAD_STARS`' })
  @Returns(okResult)
  async rate(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(driverRatingBody)) body: DriverRatingBody,
  ): Promise<Ok> {
    await this.steps.rate(auth.userId, body);
    return { ok: true };
  }

  @Post('trip/finish')
  @HttpCode(200)
  @ApiOperation({ summary: '"Not now": the trip leaves the phone without a rating' })
  @ApiBody({ schema: apiSchema(stepMeta) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`' })
  @Returns(okResult)
  async finish(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(stepMeta)) _body: StepMeta,
  ): Promise<Ok> {
    await this.steps.finish(auth.userId);
    return { ok: true };
  }

  @Post('trip/evidence')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Where to send a photo a step named (PUT the JPEG there with these headers)',
    description:
      'The link is on this API (a path starting with "/"), works for 30 minutes and only for the file with the fingerprint the step named.',
  })
  @ApiBody({ schema: apiSchema(evidenceInfo) })
  @ApiResponse({ status: 409, description: '`STEP_FIRST` (the step has not arrived yet)' })
  @ApiResponse({ status: 422, description: '`PHOTO_CHANGED`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_UPLOADS`' })
  @Returns(evidenceLink)
  link(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(evidenceInfo)) body: EvidenceInfo,
  ): Promise<z.infer<typeof evidenceLink>> {
    return this.evidence.link(auth.userId, body);
  }

  @Post('trip/evidence/:id/uploaded')
  @HttpCode(200)
  @ApiOperation({ summary: 'The photo was sent; the server checked its fingerprint' })
  @ApiResponse({ status: 409, description: '`STEP_FIRST`, `NOT_UPLOADED`' })
  @Returns(okResult)
  async uploaded(@CurrentApp() auth: AppAuthContext, @Param('id') id: string): Promise<Ok> {
    await this.evidence.confirm(auth.userId, id);
    return { ok: true };
  }

  @Get('trip/messages')
  @ApiOperation({ summary: 'Chat with the customer on the current trip (newest 200)' })
  @Returns(z.array(driverChatMessage))
  messages(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof driverChatMessage>[]> {
    return this.talk.driverMessages(auth.userId);
  }

  @Post('trip/messages')
  @ApiOperation({ summary: 'Send the customer a message (until delivery)' })
  @ApiBody({ schema: apiSchema(messageBody) })
  @ApiResponse({ status: 409, description: '`NO_TRIP`, `CHAT_CLOSED`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS`' })
  @Returns(driverChatMessage, 201)
  send(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(messageBody)) body: MessageBody,
  ): Promise<z.infer<typeof driverChatMessage>> {
    return this.talk.driverSend(auth.userId, body.text);
  }

  @Get('trips')
  @ApiOperation({ summary: 'Trips this driver finished or that ended, newest first (100)' })
  @Returns(z.array(pastTripView))
  past(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof pastTripView>[]> {
    return this.views.pastTrips(auth.userId);
  }

  @Get('trips/:id')
  @ApiOperation({ summary: 'One past trip, with the delivery photo' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(pastTripView)
  async pastOne(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
  ): Promise<z.infer<typeof pastTripView>> {
    return this.views.pastTrip(auth.userId, id);
  }
}

/** The file of a trip photo, sent to the link the driver was given. */
@ApiTags('driving')
@Controller({ path: 'trip-photos', version: '1' })
export class TripPhotoController {
  constructor(private readonly evidence: TripEvidenceService) {}

  @Put(':id')
  @HttpCode(200)
  @ApiOperation({
    summary: 'A trip photo, by its upload link (no session: the link is signed)',
    description: `JPEG or PNG, at most ${MAX_PHOTO_BYTES / 1024 / 1024} MB, with the fingerprint the step named.`,
  })
  @ApiHeader({ name: 'X-Upload-Token', required: true })
  @ApiConsumes('image/jpeg', 'image/png')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 403, description: '`LINK_ENDED`' })
  @ApiResponse({ status: 413, description: '`PHOTO_TOO_LARGE`' })
  @ApiResponse({ status: 415, description: '`PHOTO_TYPE`' })
  @ApiResponse({ status: 422, description: '`NOT_A_PHOTO`, `PHOTO_CHANGED`' })
  @Returns(okResult)
  async put(
    @Param('id') id: string,
    @Headers('x-upload-token') token: string | undefined,
    @Req() req: Request,
  ): Promise<Ok> {
    await this.evidence.checkLink(id, token);
    await this.evidence.upload(id, await readPhoto(req));
    return { ok: true };
  }
}

/** One photo of the goods saved; `count`: how many the booking has now. */
const loadPhotoAdded = z.object({ id: z.string(), count: z.number().int() });

/** The customer's side of the trip (CArrived, CShare, CDelivered, CRate, CChat, CGoods). */
@ApiTags('trips')
@AppAuth('customer')
@Controller({ path: 'trips/:id', version: '1' })
export class CustomerTripController {
  constructor(
    private readonly trips: CustomerTripService,
    private readonly loadPhotos: LoadPhotosService,
  ) {}

  @Post('load-photos')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Add a photo of the goods (CGoods, D-110), after the booking is saved',
    description: `The body is the photo itself (JPEG or PNG, at most ${MAX_PHOTO_BYTES / 1024 / 1024} MB), checked by its bytes; its location and phone details are removed (D-101). Up to ${MAX_LOAD_PHOTOS} per booking, until the trip starts. The driver sees them once the trip is theirs, staff on the booking page.`,
  })
  @ApiConsumes('image/jpeg', 'image/png')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({
    status: 409,
    description: '`WRONG_STATE` (the trip has started or ended), `TOO_MANY_PHOTOS`',
  })
  @ApiResponse({ status: 413, description: '`PHOTO_TOO_LARGE`' })
  @ApiResponse({ status: 415, description: '`PHOTO_TYPE`' })
  @ApiResponse({ status: 422, description: '`NOT_A_PHOTO`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_UPLOADS`: 30 an hour' })
  @Returns(loadPhotoAdded)
  async addLoadPhoto(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<z.infer<typeof loadPhotoAdded>> {
    await this.loadPhotos.before(auth.userId, id);
    return this.loadPhotos.add(auth.userId, id, await readPhoto(req));
  }

  @Post('loading-done')
  @HttpCode(200)
  @ApiOperation({ summary: '"Loading is done": waiting stops counting' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`WRONG_STATE` (only at the pickup)' })
  @Returns(okResult)
  async loadingDone(@CurrentApp() auth: AppAuthContext, @Param('id') id: string): Promise<Ok> {
    await this.trips.loadingDone(auth.userId, id);
    return { ok: true };
  }

  @Post('share')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Someone else receives the goods; they get a text with the truck, driver and tracking link',
  })
  @ApiBody({ schema: apiSchema(shareBody) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS`' })
  @Returns(okResult)
  async share(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Body(new ZodPipe(shareBody)) body: ShareBody,
    @Client() client: ClientInfo,
  ): Promise<Ok> {
    await this.trips.share(auth.userId, id, body, client);
    return { ok: true };
  }

  @Post('cash-paid')
  @HttpCode(200)
  @ApiOperation({
    summary: '"I have paid": kept beside the driver’s "I have the cash", which completes the trip',
  })
  @ApiResponse({ status: 409, description: '`WRONG_STATE` (only after delivery)' })
  @Returns(okResult)
  async cashPaid(@CurrentApp() auth: AppAuthContext, @Param('id') id: string): Promise<Ok> {
    await this.trips.cashPaid(auth.userId, id);
    return { ok: true };
  }

  @Post('rating')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Rate the driver: completed trips only, once',
    description:
      'A written review with a phone number or e-mail address is held for a moderator; the stars still count.',
  })
  @ApiBody({ schema: apiSchema(customerRatingBody) })
  @ApiResponse({ status: 409, description: '`ALREADY_RATED`, `WRONG_STATE`' })
  @ApiResponse({ status: 422, description: '`BAD_STARS`' })
  @Returns(ratingResult)
  rate(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Body(new ZodPipe(customerRatingBody)) body: CustomerRatingBody,
  ): Promise<z.infer<typeof ratingResult>> {
    return this.trips.rate(auth.userId, id, body);
  }

  @Get('messages')
  @ApiOperation({ summary: 'Chat with the driver (newest 200)' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(z.array(customerChatMessage))
  messages(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
  ): Promise<z.infer<typeof customerChatMessage>[]> {
    return this.trips.customerMessages(auth.userId, id);
  }

  @Post('messages')
  @ApiOperation({ summary: 'Send the driver a message (until delivery)' })
  @ApiBody({ schema: apiSchema(messageBody) })
  @ApiResponse({ status: 409, description: '`CHAT_CLOSED`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS`' })
  @Returns(customerChatMessage, 201)
  send(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Body(new ZodPipe(messageBody)) body: MessageBody,
  ): Promise<z.infer<typeof customerChatMessage>> {
    return this.trips.customerSend(auth.userId, id, body.text);
  }
}
