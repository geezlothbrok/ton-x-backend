import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBody, ApiHeader, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiError } from '../common/api-error.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { DispatchService } from '../dispatch/dispatch.service.js';
import { assignBody, candidateView, type AssignBody } from '../dispatch/dispatch.schemas.js';
import { DispatchViews } from '../dispatch/views.service.js';
import { TripStepsService } from '../trips/trip-steps.service.js';
import {
  adminBookingsQuery,
  cancelBody,
  createBookingBody,
  idempotencyKey,
  rescheduleBody,
  tripsQuery,
  type AdminBookingsQuery,
  type CancelBody,
  type CreateBookingBody,
} from './bookings.schemas.js';
import { BookingsService } from './bookings.service.js';
import {
  bookableTruck,
  staffBookingBody,
  staffQuote,
  staffQuoteBody,
  type StaffBookingBody,
  type StaffQuoteBody,
} from './staff-bookings.schemas.js';
import { StaffBookingsService } from './staff-bookings.service.js';
import { PaymentsService } from '../money/payments.service.js';
import {
  closeTripBody,
  staffCancelBody,
  type CloseTripBody,
  type StaffCancelBody,
} from './staff-trip.schemas.js';
import { StaffTripService } from './staff-trip.service.js';
import {
  adminBooking,
  adminBookingList,
  bookingCreated,
  bookingStatusView,
  bookingSummary,
  tripProof,
  tripSummary,
} from './bookings.views.js';
import { TripProofService } from './trip-proof.service.js';

const ok = z.object({ ok: z.literal(true) });
const cancelledTrip = z.object({
  ok: z.literal(true),
  /** The late cancel fee in cedis (D-096): 0 before the driver arrived. */
  fee: z.number(),
});

/** Booking a truck in the customer app (CReview, CSearching, CScheduled, Trips). */
@ApiTags('booking')
@AppAuth('customer')
@Controller({ version: '1' })
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Post('bookings')
  @ApiOperation({
    summary: 'Book a truck from a quote',
    description:
      "Keeps the quote's prices, checks again that a truck of this type can take the journey (Spec §18), and applies the promo code. Sending the same request again with the same `Idempotency-Key` gives back the same booking.",
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '8–64 letters, digits, - or _',
  })
  @ApiBody({ schema: apiSchema(createBookingBody) })
  @ApiResponse({ status: 400, description: '`IDEMPOTENCY_KEY_NEEDED`' })
  @ApiResponse({ status: 403, description: '`BLOCKED`' })
  @ApiResponse({
    status: 409,
    description:
      '`QUOTE_ENDED`, `ROUTE_CHANGED`, `TRUCK_UNAVAILABLE`, `NOT_ELIGIBLE` with `reason`, `PRICE_CHANGED` with `total`, `PROMO_USED`, `PROMO_FIRST_TRIP`',
  })
  @ApiResponse({ status: 410, description: '`PROMO_ENDED`' })
  @ApiResponse({
    status: 422,
    description: '`IDEMPOTENCY_KEY_REUSED`, `INVALID` (when), `PROMO_NOT_FOR_TRUCK`',
  })
  @ApiResponse({ status: 429, description: '`TOO_MANY_BOOKINGS`' })
  @Returns(bookingCreated, 201)
  create(
    @CurrentApp() auth: AppAuthContext,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodPipe(createBookingBody)) body: CreateBookingBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof bookingCreated>> {
    const k = idempotencyKey.safeParse(key);
    if (!k.success) throw apiError(400, 'IDEMPOTENCY_KEY_NEEDED');
    return this.bookings.create(auth.userId, k.data, body, client);
  }

  @Get('bookings/:id')
  @ApiOperation({ summary: 'A sent booking ("TX-20501")' })
  @Returns(bookingSummary)
  one(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
  ): Promise<z.infer<typeof bookingSummary>> {
    return this.bookings.summary(auth.userId, id);
  }

  @Get('bookings/:id/status')
  @ApiOperation({
    summary: 'Finding a driver: searching, found, booked for later, none, cancelled',
  })
  @Returns(bookingStatusView)
  status(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
  ): Promise<z.infer<typeof bookingStatusView>> {
    return this.bookings.status(auth.userId, id);
  }

  @Patch('bookings/:id')
  @ApiOperation({ summary: 'Change the pickup time of a booking for later (CScheduled)' })
  @ApiBody({ schema: apiSchema(rescheduleBody) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`' })
  @ApiResponse({ status: 422, description: '`INVALID` (when)' })
  @Returns(bookingSummary)
  reschedule(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Body(new ZodPipe(rescheduleBody)) body: z.infer<typeof rescheduleBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof bookingSummary>> {
    return this.bookings.reschedule(auth.userId, id, body.when, client);
  }

  @Post('bookings/:id/cancel')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Cancel a booking before a driver has it (free; the reason is optional, D-022)',
  })
  @ApiBody({ schema: apiSchema(cancelBody) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`' })
  @Returns(ok)
  cancel(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Body(new ZodPipe(cancelBody)) body: CancelBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof ok>> {
    return this.bookings.cancel(auth.userId, id, body, client);
  }

  @Post('bookings/:id/retry')
  @HttpCode(200)
  @ApiOperation({ summary: '"Try again" after no driver was found, at the same price' })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`' })
  @Returns(bookingCreated)
  retry(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
  ): Promise<z.infer<typeof bookingCreated>> {
    return this.bookings.retry(auth.userId, id);
  }

  @Post('trips/:id/cancel')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Cancel a trip before the goods are loaded (the reason is optional). Free until the driver arrives; then the late cancel fee (D-096)',
    description:
      'At the pickup, send `acceptFee` with the fee the customer saw; without it, or with another amount, the answer is 409 `LATE_FEE` with the `fee` to show. The fee waits on the account and is paid with the next trip that starts.',
  })
  @ApiBody({ schema: apiSchema(cancelBody) })
  @ApiResponse({ status: 409, description: '`WRONG_STATE`, `LATE_FEE` with `fee`' })
  @Returns(cancelledTrip)
  cancelTrip(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Body(new ZodPipe(cancelBody)) body: CancelBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof cancelledTrip>> {
    return this.bookings.cancelTrip(auth.userId, id, body, client);
  }

  @Get('trips')
  @ApiOperation({
    summary: 'The Trips tab: active (driver on the way, booked for later) or past (cancelled)',
  })
  @ApiQuery({ name: 'scope', enum: ['active', 'past'] })
  @Returns(z.array(tripSummary))
  trips(
    @CurrentApp() auth: AppAuthContext,
    @Query(new ZodPipe(tripsQuery)) q: z.infer<typeof tripsQuery>,
  ): Promise<z.infer<typeof tripSummary>[]> {
    return this.bookings.trips(auth.userId, q.scope);
  }
}

/** Admin Bookings (ABookings, ABooking, ADispatch). Money changes come with step 4. */
@ApiTags('admin bookings')
@Controller({ path: 'admin/bookings', version: '1' })
export class AdminBookingsController {
  constructor(
    private readonly bookings: BookingsService,
    private readonly staffBookings: StaffBookingsService,
    private readonly dispatch: DispatchService,
    private readonly views: DispatchViews,
    private readonly steps: TripStepsService,
    private readonly staffTrips: StaffTripService,
    private readonly payments: PaymentsService,
    private readonly proof: TripProofService,
  ) {}

  @Get()
  @RequirePermission('bookings.view')
  @ApiOperation({ summary: 'Bookings, newest first, with status, period and search filters' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['all', 'no_driver', 'scheduled', 'to_pickup', 'on_the_way', 'delivered', 'cancelled'],
  })
  @ApiQuery({ name: 'period', required: false, enum: ['today', '7d', 'month'] })
  @ApiQuery({ name: 'q', required: false, description: 'Trip number or customer name' })
  @ApiQuery({ name: 'money', required: false, enum: ['waiting'] })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @Returns(adminBookingList)
  list(
    @Query(new ZodPipe(adminBookingsQuery)) q: AdminBookingsQuery,
  ): Promise<z.infer<typeof adminBookingList>> {
    return this.bookings.adminList(q);
  }

  // New booking for a caller (D-040). These come before ':id' so they are not read as one.

  @Get('truck-types')
  @RequirePermission('bookings.create')
  @ApiOperation({ summary: 'Truck types that can be booked for a caller: shown and priced' })
  @Returns(z.array(bookableTruck))
  trucks(): Promise<z.infer<typeof bookableTruck>[]> {
    return this.staffBookings.trucks();
  }

  @Post('quote')
  @HttpCode(200)
  @RequirePermission('bookings.create')
  @ApiOperation({
    summary: 'The price of one truck type on a route, line by line, and whether it can go',
    description:
      'From the saved prices and a road route, as for the customer app. Nothing is kept: the booking works the price out again and compares `priceVersion` and `total`.',
  })
  @ApiBody({ schema: apiSchema(staffQuoteBody) })
  @ApiResponse({ status: 422, description: '`SAME_PLACE`, `NO_TRUCK`' })
  @Returns(staffQuote)
  quote(
    @Body(new ZodPipe(staffQuoteBody)) body: StaffQuoteBody,
  ): Promise<z.infer<typeof staffQuote>> {
    return this.staffBookings.quote(body);
  }

  @Post()
  @RequirePermission('bookings.create')
  @ApiOperation({
    summary: 'Book a truck for a caller',
    description:
      "Finds the caller's account by phone or makes one (the number is checked by code when they first sign in), checks the price and the journey (Spec §18), then nearby drivers get the offer, or with `findDriver: manual` a load for now waits for staff to give it to a driver. The caller gets a text with the trip. Sending the same request again with the same `Idempotency-Key` gives back the same booking.",
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '8–64 letters, digits, - or _',
  })
  @ApiBody({ schema: apiSchema(staffBookingBody) })
  @ApiResponse({ status: 400, description: '`IDEMPOTENCY_KEY_NEEDED`' })
  @ApiResponse({
    status: 409,
    description: '`CUSTOMER_BLOCKED`, `PRICE_CHANGED` with `total`, `NOT_ELIGIBLE` with `reason`',
  })
  @ApiResponse({
    status: 422,
    description:
      '`SAME_PLACE`, `NO_TRUCK`, `INVALID` with `field` (pickupAt, customerName), `IDEMPOTENCY_KEY_REUSED`',
  })
  @ApiResponse({ status: 429, description: '`TOO_MANY_BOOKINGS`' })
  @Returns(adminBooking, 201)
  create(
    @CurrentStaff() auth: StaffWithSession,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodPipe(staffBookingBody)) body: StaffBookingBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adminBooking>> {
    const k = idempotencyKey.safeParse(key);
    if (!k.success) throw apiError(400, 'IDEMPOTENCY_KEY_NEEDED');
    return this.staffBookings.create(auth.staff, k.data, body, client);
  }

  @Get(':id')
  @RequirePermission('bookings.view')
  @ApiOperation({ summary: 'One booking ("TX-20501")' })
  @Returns(adminBooking)
  one(@Param('id') id: string): Promise<z.infer<typeof adminBooking>> {
    return this.bookings.adminOne(id);
  }

  @Post(':id/proof/open')
  @HttpCode(200)
  @RequirePermission('bookings.view', 'complaints.evidence')
  @ApiOperation({
    summary:
      'Proof of delivery: loading photos and PIN check, receiver, signature, delivery photo and place, cash confirmations, ratings',
    description:
      'Photo links work for 5 minutes (`expiresAt`); open it again for new ones. Every opening is a security record (D-077). The signature is SVG path data only, exactly as the driver sent it.',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(tripProof)
  openProof(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof tripProof>> {
    return this.proof.open(auth.staff, id, client);
  }

  @Get(':id/candidates')
  @RequirePermission('bookings.assign')
  @ApiOperation({
    summary:
      'Closest free drivers who can take the load (online, right truck, Spec §18), up to 50 km',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(z.array(candidateView))
  candidates(@Param('id') id: string): Promise<z.infer<typeof candidateView>[]> {
    return this.views.candidates(id);
  }

  @Post(':id/assign')
  @HttpCode(200)
  @RequirePermission('bookings.assign')
  @ApiOperation({
    summary: 'Give the load to a driver, or change the driver before pickup',
    description:
      'The driver must drive this truck type, be able to take the journey (Spec §18) and be free; for a load for now they must also be online. Any open offer is withdrawn.',
  })
  @ApiBody({ schema: apiSchema(assignBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({
    status: 409,
    description:
      '`TRIP_FINISHED`, `SAME_DRIVER`, `BLOCKED` (the customer and the driver blocked each other), `WRONG_TRUCK`, `NOT_ELIGIBLE` with `reason`, `DRIVER_OFFLINE`, `DRIVER_TAKEN`',
  })
  @Returns(adminBooking)
  async assign(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(assignBody)) body: AssignBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adminBooking>> {
    await this.dispatch.assign(auth.staff, id, body.driverId, client);
    return this.bookings.adminOne(id);
  }

  @Post(':id/unlock-pin')
  @HttpCode(200)
  @RequirePermission('bookings.assign')
  @ApiOperation({
    summary: 'Unlock the loading PIN after three wrong tries (call the customer first)',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`NOT_LOCKED`' })
  @Returns(adminBooking)
  async unlockPin(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adminBooking>> {
    await this.steps.unlockPin(auth.staff, id, client);
    return this.bookings.adminOne(id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('bookings.assign')
  @ApiOperation({
    summary: 'Cancel a booking or trip up to the pickup, with a reason and who it is put on',
    description:
      'Searching, offered (the offer is withdrawn), a driver on the way, or at the pickup. Promo codes and staff discounts come back, the customer and any driver are told, no fee. After loading it is refused: deliver, then close the trip. Sending it again changes nothing.',
  })
  @ApiBody({ schema: apiSchema(staffCancelBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({
    status: 409,
    description:
      '`LOADED` (goods on the truck), `DELIVERED` (close it instead), `TRIP_FINISHED`, `NO_DRIVER` (put on the driver, but none has the load)',
  })
  @Returns(adminBooking)
  async cancel(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(staffCancelBody)) body: StaffCancelBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adminBooking>> {
    await this.staffTrips.cancel(auth.staff, id, body, client);
    return this.bookings.adminOne(id);
  }

  @Post(':id/close')
  @HttpCode(200)
  @RequirePermission('payments.change')
  @ApiOperation({
    summary: 'Close a delivered trip waiting for its cash: paid, or not paid',
    description:
      '`paid` completes the trip with the cash checked by staff; its TON X fee goes on the driver’s open week. `unpaid` makes it DISPUTED: no fee, the customer owes the cash, and it can be closed as paid later. Either way the driver is free. Sending it again changes nothing.',
  })
  @ApiBody({ schema: apiSchema(closeTripBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({
    status: 409,
    description: '`NOT_DELIVERED`, `ALREADY_PAID` (completed: use Adjust money for a refund)',
  })
  @Returns(adminBooking)
  async close(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(closeTripBody)) body: CloseTripBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adminBooking>> {
    await this.payments.close(auth.staff, id, body, client);
    return this.bookings.adminOne(id);
  }
}
