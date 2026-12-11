import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { STATUS_FILTERS } from './admin-drivers.rules.js';
import { AdminDriversService } from './admin-drivers.service.js';
import { driverDetail, driverList } from './admin-drivers.views.js';

const TRUCKS = ['all', 'light', 'cargo', 'towing', 'container'] as const;

const listQuery = z.object({
  status: z.enum(STATUS_FILTERS).default('all'),
  truck: z.enum(TRUCKS).default('all'),
  q: z.string().max(80).default(''),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const blockBody = z.object({
  length: z.enum(['7d', '30d', 'review']),
  reason: z.string().max(500),
});
const idParam = new ZodPipe(z.uuid());

/** Admin Drivers (ADrivers, ADriver, ABlock; D-030). */
@ApiTags('admin drivers')
@Controller({ path: 'admin/drivers', version: '1' })
export class AdminDriversController {
  constructor(private readonly drivers: AdminDriversService) {}

  @Get()
  @RequirePermission('drivers.view')
  @ApiOperation({
    summary: 'Approved drivers: on a trip, online, offline, blocked, then by trips',
    description: '"online" includes drivers on a trip. Search covers name and plate.',
  })
  @ApiQuery({ name: 'status', required: false, enum: STATUS_FILTERS })
  @ApiQuery({ name: 'truck', required: false, enum: TRUCKS })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @Returns(driverList)
  list(
    @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>,
  ): Promise<z.infer<typeof driverList>> {
    return this.drivers.list(q);
  }

  @Get(':id')
  @RequirePermission('drivers.view')
  @ApiOperation({ summary: 'One driver: score, money, complaints, truck, papers and any block' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(driverDetail)
  detail(@Param('id', idParam) id: string): Promise<z.infer<typeof driverDetail>> {
    return this.drivers.detail(id);
  }

  @Post(':id/block')
  @HttpCode(200)
  @RequirePermission('drivers.block')
  @ApiOperation({
    summary: 'Block a driver for 7 days, 30 days or until reviewed',
    description:
      'No new loads from now on. With no trip under way the driver goes offline now; ' +
      'a trip under way finishes (D-030).',
  })
  @ApiBody({ schema: apiSchema(blockBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_BLOCKED`' })
  @ApiResponse({ status: 422, description: '`REASON_NEEDED`' })
  @Returns(driverDetail)
  block(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Body(new ZodPipe(blockBody)) body: z.infer<typeof blockBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof driverDetail>> {
    return this.drivers.block(auth.staff, id, body.length, body.reason, client);
  }

  @Delete(':id/block')
  @RequirePermission('drivers.block')
  @ApiOperation({ summary: 'Lift the block; the driver goes online again in the app' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(driverDetail)
  unblock(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof driverDetail>> {
    return this.drivers.unblock(auth.staff, id, client);
  }
}
