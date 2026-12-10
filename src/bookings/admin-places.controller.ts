import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { Returns } from '../common/api-schema.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { pickedPlace, placesQuery } from './staff-bookings.schemas.js';
import { StaffBookingsService } from './staff-bookings.service.js';

/** Place search for New booking (D-040); Google Places behind the same search later (D-015). */
@ApiTags('admin bookings')
@Controller({ path: 'admin/places', version: '1' })
export class AdminPlacesController {
  constructor(private readonly staffBookings: StaffBookingsService) {}

  @Get()
  @RequirePermission('bookings.create')
  @ApiOperation({ summary: 'Up to six places matching the words typed' })
  @ApiQuery({ name: 'q' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_SEARCHES`' })
  @Returns(z.array(pickedPlace))
  search(
    @CurrentStaff() auth: StaffWithSession,
    @Query(new ZodPipe(placesQuery)) q: z.infer<typeof placesQuery>,
  ): Promise<z.infer<typeof pickedPlace>[]> {
    return this.staffBookings.searchPlaces(auth.staff.id, q.q);
  }
}
