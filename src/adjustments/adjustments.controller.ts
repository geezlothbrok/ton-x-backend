import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { BookingsService } from '../bookings/bookings.service.js';
import { adjustmentView as adjustmentSchema, adminBooking } from '../bookings/bookings.views.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { ADJUSTMENT_KINDS, REASON_MAX } from './adjustment.rules.js';
import { AdjustmentsService } from './adjustments.service.js';

const adjustBody = z.object({
  kind: z.enum(ADJUSTMENT_KINDS),
  /** Cedis, above zero, at most 2 decimals. */
  amount: z.number(),
  /** Required; the customer and the driver may be told it. */
  reason: z.string().max(REASON_MAX),
});
const idParam = new ZodPipe(z.uuid());

/** Money changes on a trip (ARefund; D-029, D-032). Needs "Change money on trips". */
@ApiTags('admin bookings')
@Controller({ path: 'admin/bookings', version: '1' })
export class AdminAdjustmentsController {
  constructor(
    private readonly adjustments: AdjustmentsService,
    private readonly bookings: BookingsService,
  ) {}

  @Post(':id/adjustments')
  @HttpCode(200)
  @RequirePermission('bookings.adjust')
  @ApiOperation({
    summary:
      'Change money on a trip: a discount on the next trip, a lower driver fee, a cash refund',
    description:
      'Limits (`money.limits` on the trip): a discount up to the fare and the most off one trip (D-033); a lower driver fee on a delivered trip up to what the driver owes for it; a cash refund on a delivered trip up to the cash paid. Over GH₵ 500 the change is saved as `waiting_approval` and changes nothing until a different staff member approves it.',
  })
  @ApiBody({ schema: apiSchema(adjustBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`TRIP_CANCELLED`' })
  @ApiResponse({
    status: 422,
    description: '`AMOUNT_INVALID`, `REASON_NEEDED`, `TOO_MUCH` with `max` (cedis)',
  })
  @Returns(adjustmentSchema)
  adjust(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(adjustBody)) body: z.infer<typeof adjustBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adjustmentSchema>> {
    return this.adjustments.adjust(auth.staff, id, body, client);
  }

  @Post(':id/adjustments/:adjustmentId/approve')
  @HttpCode(200)
  @RequirePermission('bookings.adjust')
  @ApiOperation({
    summary: 'Approve a money change waiting for a second admin (not one you asked for)',
  })
  @ApiResponse({ status: 403, description: '`SAME_PERSON`' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({
    status: 409,
    description: '`ALREADY_DECIDED`, `TRIP_CANCELLED`, `TOO_MUCH` with `max` (the trip changed)',
  })
  @Returns(adminBooking)
  async approve(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Param('adjustmentId', idParam) adjustmentId: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adminBooking>> {
    await this.adjustments.decide(auth.staff, id, adjustmentId, true, client);
    return this.bookings.adminOne(id);
  }

  @Post(':id/adjustments/:adjustmentId/decline')
  @HttpCode(200)
  @RequirePermission('bookings.adjust')
  @ApiOperation({
    summary: 'Decline a money change waiting for a second admin; nothing changes',
  })
  @ApiResponse({ status: 403, description: '`SAME_PERSON`' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_DECIDED`' })
  @Returns(adminBooking)
  async decline(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Param('adjustmentId', idParam) adjustmentId: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adminBooking>> {
    await this.adjustments.decide(auth.staff, id, adjustmentId, false, client);
    return this.bookings.adminOne(id);
  }
}
