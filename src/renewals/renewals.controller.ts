import { Body, Controller, Get, Param, Put, Query, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { paperEndsOn } from '../registration/registration.schemas.js';
import { MAX_PHOTO_BYTES, readPhoto } from '../storage/photo.js';
import { RenewalsService } from './renewals.service.js';
import {
  RENEWED_PAPERS,
  renewal,
  renewalList,
  renewalSent,
  type RenewedPaper,
} from './renewals.views.js';

const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) });
const verdictBody = z.object({
  verdict: z.enum(['ok', 'redo']),
  /** "Looks right": the end date read from the photo, if it differs from what was typed. */
  endsOn: z.iso.date().optional(),
  /** "Ask for a new photo": what the driver reads on My documents. */
  message: z.string().max(300).optional(),
});

/** A driver renewing a paper after approval (D-047). */
@ApiTags('driver registration')
@AppAuth('driver')
@Controller({ path: 'drivers/me', version: '1' })
export class DriverRenewalsController {
  constructor(private readonly renewals: RenewalsService) {}

  @Put('renewals/:paper')
  @ApiOperation({
    summary: 'Send a new photo of the licence, roadworthy or insurance',
    description: `For approved drivers. The body is the photo (JPEG or PNG, at most ${MAX_PHOTO_BYTES / 1024 / 1024} MB); \`endsOn\` is the end date printed on it. The paper in use stays until an admin checks the new one. One renewal per paper waits at a time.`,
  })
  @ApiParam({ name: 'paper', enum: RENEWED_PAPERS })
  @ApiQuery({
    name: 'endsOn',
    description: 'The end date printed on the paper: today or later',
    schema: { type: 'string', format: 'date' },
  })
  @ApiConsumes('image/jpeg', 'image/png')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 409, description: '`NOT_APPROVED`, `RENEWAL_WAITING`' })
  @ApiResponse({ status: 413, description: '`PHOTO_TOO_LARGE`' })
  @ApiResponse({ status: 415, description: '`PHOTO_TYPE`' })
  @ApiResponse({ status: 422, description: '`NOT_A_PHOTO`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_UPLOADS`' })
  @Returns(renewalSent)
  async send(
    @CurrentApp() auth: AppAuthContext,
    @Param('paper', new ZodPipe(z.enum(RENEWED_PAPERS))) paper: RenewedPaper,
    @Query('endsOn', new ZodPipe(paperEndsOn)) endsOn: string,
    @Req() req: Request,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof renewalSent>> {
    await this.renewals.beforeSend(auth.userId, paper);
    const photo = await readPhoto(req);
    return this.renewals.send(auth.userId, paper, endsOn, photo, client);
  }
}

/** "Renewed papers" on Approvals (D-047). Registered before `admin/approvals/:id`. */
@ApiTags('admin approvals')
@Controller({ path: 'admin/approvals/renewals', version: '1' })
export class RenewalsController {
  constructor(private readonly renewals: RenewalsService) {}

  @Get()
  @RequirePermission('approvals.view')
  @ApiOperation({ summary: 'Renewed papers waiting, the paper that ends soonest first' })
  @ApiQuery({ name: 'limit', required: false })
  @Returns(renewalList)
  list(
    @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>,
  ): Promise<z.infer<typeof renewalList>> {
    return this.renewals.list(q.limit);
  }

  @Get(':id')
  @RequirePermission('approvals.view')
  @ApiOperation({
    summary: 'One renewed paper beside the one in use',
    description:
      'Photo links work for 5 minutes, only while it waits. Opening it is written to the audit log (once per 10 minutes per staff member and driver).',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(renewal)
  detail(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', new ZodPipe(z.uuid())) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof renewal>> {
    return this.renewals.detail(auth.staff, id, client);
  }

  @Put(':id')
  @RequirePermission('approvals.decide')
  @ApiOperation({
    summary: '"Looks right" or "Ask for a new photo"',
    description:
      '"Looks right" replaces the paper in use and texts the driver. "Ask for a new photo" needs a message and changes nothing else.',
  })
  @ApiBody({ schema: apiSchema(verdictBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_DECIDED`' })
  @ApiResponse({ status: 422, description: '`PAPER_ENDED`, `MESSAGE_NEEDED`' })
  @Returns(renewal)
  verdict(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', new ZodPipe(z.uuid())) id: string,
    @Body(new ZodPipe(verdictBody)) body: z.infer<typeof verdictBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof renewal>> {
    return this.renewals.verdict(auth.staff, id, body, client);
  }
}
