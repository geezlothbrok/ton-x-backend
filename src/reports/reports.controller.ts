import { Controller, Get, Header, Query } from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { PERIODS } from './reports.rules.js';
import { ReportsService } from './reports.service.js';
import { report } from './reports.views.js';

const periodQuery = z.object({ period: z.enum(PERIODS).default('today') });

/** Admin Reports (AReports; D-037). */
@ApiTags('admin reports')
@Controller({ path: 'admin', version: '1' })
export class AdminReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('reports')
  @RequirePermission('reports.view')
  @ApiOperation({
    summary: 'Bookings by truck group, why customers cancelled, busiest routes',
    description: 'Today, the last 7 days or the last 30 days (both including today).',
  })
  @ApiQuery({ name: 'period', required: false, enum: PERIODS })
  @Returns(report)
  report(
    @Query(new ZodPipe(periodQuery)) q: z.infer<typeof periodQuery>,
  ): Promise<z.infer<typeof report>> {
    return this.reports.report(q.period);
  }

  @Get('reports.csv')
  @RequirePermission('reports.view')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="tonx-report.csv"')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'The report as CSV (formula-safe cells); every download is in the audit log',
  })
  @ApiProduces('text/csv')
  @ApiQuery({ name: 'period', required: false, enum: PERIODS })
  @ApiResponse({ status: 200, description: 'CSV text', schema: { type: 'string' } })
  csv(
    @CurrentStaff() auth: StaffWithSession,
    @Query(new ZodPipe(periodQuery)) q: z.infer<typeof periodQuery>,
    @Client() client: ClientInfo,
  ): Promise<string> {
    return this.reports.csv(auth.staff, q.period, client);
  }
}
