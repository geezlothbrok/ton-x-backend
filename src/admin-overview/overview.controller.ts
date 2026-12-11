import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { z } from 'zod';
import { StaffAuth } from '../admin-auth/staff-auth.guard.js';
import { Returns } from '../common/api-schema.js';
import { OverviewService } from './overview.service.js';
import { overview } from './overview.views.js';

/** Admin overview (AOverview, D-028). Open to all staff (D-031); the page hides rows by permission. */
@ApiTags('admin overview')
@Controller({ path: 'admin/overview', version: '1' })
export class AdminOverviewController {
  constructor(private readonly overview: OverviewService) {}

  @Get('today')
  @StaffAuth()
  @ApiOperation({
    summary: "Today's numbers, what needs a person now, and trips running",
    description: 'Ghana time (UTC). The dashboard asks again every 30 seconds.',
  })
  @Returns(overview)
  today(): Promise<z.infer<typeof overview>> {
    return this.overview.today();
  }
}
