import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { z } from 'zod';
import { CurrentStaff, StaffAuth } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { Returns } from '../common/api-schema.js';
import { OverviewService } from './overview.service.js';
import { deskCounts, overview } from './overview.views.js';

/** Admin overview (AOverview, D-028). Open to all staff (D-031); the page hides rows by permission. */
@ApiTags('admin overview')
@Controller({ path: 'admin/overview', version: '1' })
export class AdminOverviewController {
  constructor(private readonly overview: OverviewService) {}

  @Get('today')
  @StaffAuth()
  @ApiOperation({
    summary: "Today's numbers, what needs a person now, and trips running",
    description:
      'Ghana time (UTC). The dashboard asks again every 30 seconds. `needs.moneyToApprove` leaves out the money changes the viewer asked for (D-032).',
  })
  @Returns(overview)
  today(@CurrentStaff() auth: StaffWithSession): Promise<z.infer<typeof overview>> {
    return this.overview.today(auth.staff.id);
  }

  @Get('desk')
  @StaffAuth()
  @ApiOperation({
    summary: 'The counts on the Support, Complaints and Bookings sidebar items',
    description:
      'Open to all staff; a desk the viewer may not see is `null`. The dashboard asks again when the live channel says a complaint or support message came in or a trip changed, and polls slowly as a fallback.',
  })
  @Returns(deskCounts)
  desk(@CurrentStaff() auth: StaffWithSession): Promise<z.infer<typeof deskCounts>> {
    return this.overview.desk(auth.staff.permissions);
  }
}
