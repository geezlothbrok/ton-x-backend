import { Body, Controller, Get, Header, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  ApiBody,
  ApiOperation,
  ApiProduces,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema, okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { AdminFeesService } from './admin-fees.service.js';
import { DriverMoneyService } from './driver-money.service.js';
import {
  earningsView,
  feeListView,
  feesDueView,
  feesQuery,
  feeView,
  markPaidBody,
  notReceivedBody,
  PAYMENT_FILTERS,
  paymentListView,
  paymentsFilter,
  paymentsQuery,
  paymentView,
  remindLateView,
  reportFeesBody,
  scoreView,
  FEE_STATUSES,
  type FeesQuery,
  type MarkPaidBody,
  type PaymentsFilter,
  type PaymentsQuery,
  type ReportFeesBody,
} from './money.schemas.js';
import { PaymentsService } from './payments.service.js';

/** Earnings and TON X fees in the driver app (DEarnings, DFees; D-055). */
@ApiTags('driver money')
@AppAuth('driver')
@Controller({ path: 'drivers/me', version: '1' })
export class DriverMoneyController {
  constructor(private readonly money: DriverMoneyService) {}

  @Get('earnings')
  @ApiOperation({ summary: 'The last 7 days: what the driver kept, trips, cash and fees' })
  @Returns(earningsView)
  earnings(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof earningsView>> {
    return this.money.earnings(auth.userId);
  }

  @Get('score')
  @ApiOperation({
    summary: 'The driver’s score: rating, loads accepted, trips completed, on time (DScore)',
    description:
      'The rating and completed share are the Earnings figures; loads accepted is the admin dispatch figure (offers in the last 30 days). Null means nothing to count yet.',
  })
  @Returns(scoreView)
  score(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof scoreView>> {
    return this.money.score(auth.userId);
  }

  @Get('fees')
  @ApiOperation({
    summary: 'TON X fees owed now, when they are due, and where to pay',
    description:
      'Weeks run Monday to Sunday (Ghana time); fees are due on the Settings weekday after the week (Monday unless changed) and late from the day after (D-055, D-037).',
  })
  @Returns(feesDueView)
  fees(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof feesDueView>> {
    return this.money.fees(auth.userId);
  }

  @Post('fees/payments')
  @HttpCode(200)
  @ApiOperation({
    summary: '"I have paid": the MoMo transaction ID, for staff to check',
    description:
      'Covers every fee owed now, this week included. The driver can go online while staff check it. Sending the same transaction again is accepted once.',
  })
  @ApiBody({ schema: apiSchema(reportFeesBody) })
  @ApiResponse({
    status: 409,
    description:
      '`NOTHING_OWED`, `AMOUNT_CHANGED` with `amount`, `TRANSACTION_ID_USED`, `TRANSACTION_ID_NOT_FOUND` (staff could not find it, D-090)',
  })
  @ApiResponse({ status: 422, description: '`TRANSACTION_ID_INVALID`' })
  @Returns(okResult)
  report(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(reportFeesBody)) body: ReportFeesBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof okResult>> {
    return this.money.report(auth.userId, body, client);
  }
}

/** Cash payments (APayments; D-055). */
@ApiTags('admin payments')
@Controller({ path: 'admin', version: '1' })
export class AdminPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('payments')
  @RequirePermission('payments.view')
  @ApiOperation({ summary: 'Cash payments on one day, with the day added up' })
  @ApiQuery({ name: 'day', required: false, description: 'YYYY-MM-DD (default today)' })
  @ApiQuery({ name: 'status', required: false, enum: PAYMENT_FILTERS })
  @ApiQuery({ name: 'q', required: false, description: 'Trip number or driver name' })
  @ApiQuery({ name: 'limit', required: false })
  @Returns(paymentListView)
  list(
    @Query(new ZodPipe(paymentsQuery)) q: PaymentsQuery,
  ): Promise<z.infer<typeof paymentListView>> {
    return this.payments.list(q);
  }

  @Get('payments.csv')
  @RequirePermission('payments.view')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="tonx-payments.csv"')
  @ApiOperation({ summary: 'The filtered day as CSV' })
  @ApiProduces('text/csv')
  @ApiQuery({ name: 'day', required: false })
  @ApiQuery({ name: 'status', required: false, enum: PAYMENT_FILTERS })
  @ApiQuery({ name: 'q', required: false })
  @ApiResponse({ status: 200, description: 'CSV text', schema: { type: 'string' } })
  csv(@Query(new ZodPipe(paymentsFilter)) f: PaymentsFilter): Promise<string> {
    return this.payments.csv(f);
  }

  @Post('payments/:tripId/mark-paid')
  @HttpCode(200)
  @RequirePermission('payments.change')
  @ApiOperation({
    summary: 'Mark a payment paid after checking with the customer',
    description: 'A trip the driver said was not paid is completed, and its fee is owed.',
  })
  @ApiBody({ schema: apiSchema(markPaidBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_CONFIRMED`' })
  @ApiResponse({ status: 422, description: '`HOW_NEEDED`' })
  @Returns(paymentView)
  markPaid(
    @CurrentStaff() auth: StaffWithSession,
    @Param('tripId') tripId: string,
    @Body(new ZodPipe(markPaidBody)) body: MarkPaidBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof paymentView>> {
    return this.payments.markPaid(auth.staff, tripId, body, client);
  }
}

/** Driver fees (AFees; D-055). */
@ApiTags('admin fees')
@Controller({ path: 'admin/fees', version: '1' })
export class AdminFeesController {
  constructor(private readonly fees: AdminFeesService) {}

  @Get()
  @RequirePermission('fees.view')
  @ApiOperation({ summary: 'Weekly driver fees: to check first, then owed, then received' })
  @ApiQuery({ name: 'status', required: false, enum: ['all', ...FEE_STATUSES] })
  @ApiQuery({ name: 'q', required: false, description: 'Driver name or reference' })
  @ApiQuery({ name: 'limit', required: false })
  @Returns(feeListView)
  list(@Query(new ZodPipe(feesQuery)) q: FeesQuery): Promise<z.infer<typeof feeListView>> {
    return this.fees.list(q);
  }

  @Post('remind-late')
  @HttpCode(200)
  @RequirePermission('fees.change')
  @ApiOperation({ summary: 'Remind every driver with late fees (once a day each)' })
  @Returns(remindLateView)
  remindLate(
    @CurrentStaff() auth: StaffWithSession,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof remindLateView>> {
    return this.fees.remindLate(auth.staff, client);
  }

  @Post(':id/received')
  @HttpCode(200)
  @RequirePermission('fees.change')
  @ApiOperation({ summary: 'Mark a week of fees received (a late driver can go online again)' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_RECEIVED` with `by`' })
  @Returns(feeView)
  received(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof feeView>> {
    return this.fees.received(auth.staff, id, client);
  }

  @Post(':id/not-received')
  @HttpCode(200)
  @RequirePermission('fees.change')
  @ApiOperation({
    summary: '"Not received": the MoMo payment the driver reported could not be found',
    description:
      'The report is taken back for every week it covered (owing or late again), the driver is told the reason, and that transaction ID cannot be sent again (D-090).',
  })
  @ApiBody({ schema: apiSchema(notReceivedBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_RECEIVED` with `by`, `NOT_REPORTED`' })
  @ApiResponse({ status: 422, description: '`REASON_NEEDED`' })
  @Returns(feeView)
  notReceived(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(notReceivedBody)) body: z.infer<typeof notReceivedBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof feeView>> {
    return this.fees.notReceived(auth.staff, id, body.reason, client);
  }

  @Post(':id/remind')
  @HttpCode(200)
  @RequirePermission('fees.change')
  @ApiOperation({ summary: 'Remind the driver (once a day; the message is sent from step 2)' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`NOTHING_TO_REMIND`, `REMINDED_TODAY`' })
  @Returns(feeView)
  remind(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof feeView>> {
    return this.fees.remind(auth.staff, id, client);
  }
}
