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
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiError } from '../common/api-error.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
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
  adminBooking,
  adminBookingList,
  bookingCreated,
  bookingStatusView,
  bookingSummary,
  tripSummary,
} from './bookings.views.js';

const ok = z.object({ ok: z.literal(true) });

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

  @Get('trips')
  @ApiOperation({ summary: 'The Trips tab: active (booked for later) or past (cancelled)' })
  @ApiQuery({ name: 'scope', enum: ['active', 'past'] })
  @Returns(z.array(tripSummary))
  trips(
    @CurrentApp() auth: AppAuthContext,
    @Query(new ZodPipe(tripsQuery)) q: z.infer<typeof tripsQuery>,
  ): Promise<z.infer<typeof tripSummary>[]> {
    return this.bookings.trips(auth.userId, q.scope);
  }
}

/** Admin Bookings (ABookings, ABooking). Assigning and money changes come with steps 3–4. */
@ApiTags('admin bookings')
@Controller({ path: 'admin/bookings', version: '1' })
export class AdminBookingsController {
  constructor(private readonly bookings: BookingsService) {}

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

  @Get(':id')
  @RequirePermission('bookings.view')
  @ApiOperation({ summary: 'One booking ("TX-20501")' })
  @Returns(adminBooking)
  one(@Param('id') id: string): Promise<z.infer<typeof adminBooking>> {
    return this.bookings.adminOne(id);
  }
}
