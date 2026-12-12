import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { apiSchema } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { AdminCustomersService } from './admin-customers.service.js';
import { Returns } from '../common/api-schema.js';
import { customerDetail, customerList } from './admin-customers.views.js';
import { customerLookup, lookupQuery } from '../bookings/staff-bookings.schemas.js';

const listQuery = z.object({
  filter: z.enum(['all', 'person', 'business', 'blocked']).default('all'),
  q: z.string().max(80).default(''),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const detailQuery = z.object({
  tripLimit: z.coerce.number().int().min(1).max(200).default(20),
});
const blockBody = z.object({
  length: z.enum(['7d', '30d', 'review']),
  reason: z.string().max(500),
});
const discountBody = z.object({
  /** Whole cedis. */
  amount: z.number(),
  /** What it is for; the customer sees it. */
  label: z.string().max(200),
});
const removeFeeBody = z.object({
  /** Why the customer no longer owes it; kept in the audit log. */
  reason: z.string().max(300),
});
const idParam = new ZodPipe(z.uuid());

/** Admin Customers (ACustomers, ACustomer). */
@ApiTags('admin customers')
@Controller({ path: 'admin/customers', version: '1' })
export class AdminCustomersController {
  constructor(private readonly customers: AdminCustomersService) {}

  @Get()
  @RequirePermission('customers.view')
  @ApiOperation({ summary: 'Customers, newest first; search by name or phone' })
  @ApiQuery({ name: 'filter', required: false, enum: ['all', 'person', 'business', 'blocked'] })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @Returns(customerList)
  list(
    @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>,
  ): Promise<z.infer<typeof customerList>> {
    return this.customers.list(q.filter, q.q, q.limit);
  }

  // Before ':id', so "lookup" is not read as one.
  @Get('lookup')
  @RequirePermission('bookings.create')
  @ApiOperation({
    summary: 'Who a phone number belongs to, for New booking (D-040)',
    description: 'Null when the number is not a customer yet; the booking then makes the account.',
  })
  @ApiQuery({ name: 'phone', description: '+233 followed by 9 digits' })
  @Returns(customerLookup)
  lookup(
    @Query(new ZodPipe(lookupQuery)) q: z.infer<typeof lookupQuery>,
  ): Promise<z.infer<typeof customerLookup>> {
    return this.customers.lookup(q.phone);
  }

  @Get(':id')
  @RequirePermission('customers.view')
  @ApiOperation({
    summary: 'One customer, with their trips, money spent and the drivers’ rating',
    description:
      'Trips: every booking, newest first, `tripLimit` at a time (20 unless asked). "Trips" ' +
      'and "Spent" count completed trips; the rating leaves out hidden reviews.',
  })
  @ApiQuery({ name: 'tripLimit', required: false })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(customerDetail)
  detail(
    @Param('id', idParam) id: string,
    @Query(new ZodPipe(detailQuery)) q: z.infer<typeof detailQuery>,
  ): Promise<z.infer<typeof customerDetail>> {
    return this.customers.detail(id, q.tripLimit);
  }

  @Post(':id/block')
  @HttpCode(200)
  @RequirePermission('customers.change')
  @ApiOperation({ summary: 'Block a customer for 7 days, 30 days or until reviewed' })
  @ApiBody({ schema: apiSchema(blockBody) })
  @ApiResponse({ status: 409, description: '`ALREADY_BLOCKED`' })
  @ApiResponse({ status: 422, description: '`REASON_NEEDED`' })
  @Returns(customerDetail)
  block(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Body(new ZodPipe(blockBody)) body: z.infer<typeof blockBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof customerDetail>> {
    return this.customers.block(auth.staff, id, body.length, body.reason, client);
  }

  @Post(':id/discounts')
  @HttpCode(200)
  @RequirePermission('customers.change')
  @ApiOperation({
    summary: 'Give money off the next trip (D-033)',
    description:
      'Whole cedis and a label the customer sees (40 letters at most). All open discounts together are at most the most off one trip (`maxDiscount`). They are used together on the customer’s next app booking without a promo code, up to its fare; cancelling that booking gives them back. The customer gets a `discount_given` notification.',
  })
  @ApiBody({ schema: apiSchema(discountBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({
    status: 422,
    description: '`AMOUNT_INVALID`, `LABEL_NEEDED`, `LABEL_TOO_LONG`, `TOO_MUCH` with `most`',
  })
  @Returns(customerDetail)
  giveDiscount(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Body(new ZodPipe(discountBody)) body: z.infer<typeof discountBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof customerDetail>> {
    return this.customers.giveDiscount(auth.staff, id, body, client);
  }

  @Post(':id/late-fees/:feeId/remove')
  @HttpCode(200)
  @RequirePermission('customers.change')
  @ApiOperation({
    summary: 'Remove a late cancel fee the customer still owes (D-096)',
    description:
      'With a reason (2 to 300 letters), kept in the audit log. The customer no longer pays it and the driver who came gets no credit for it. A fee a trip already took, or one already removed, changes nothing; the answer shows what is left.',
  })
  @ApiBody({ schema: apiSchema(removeFeeBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 422, description: '`REASON_NEEDED`' })
  @Returns(customerDetail)
  removeLateFee(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Param('feeId', idParam) feeId: string,
    @Body(new ZodPipe(removeFeeBody)) body: z.infer<typeof removeFeeBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof customerDetail>> {
    return this.customers.removeLateFee(auth.staff, id, feeId, body.reason, client);
  }

  @Delete(':id/discounts/:discountId')
  @RequirePermission('customers.change')
  @ApiOperation({
    summary: 'Remove a discount not used yet',
    description: 'One already used or removed changes nothing; the answer shows what is left.',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(customerDetail)
  removeDiscount(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Param('discountId', idParam) discountId: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof customerDetail>> {
    return this.customers.removeDiscount(auth.staff, id, discountId, client);
  }

  @Delete(':id/block')
  @RequirePermission('customers.change')
  @ApiOperation({ summary: 'Lift the block' })
  @Returns(customerDetail)
  unblock(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof customerDetail>> {
    return this.customers.unblock(auth.staff, id, client);
  }
}
