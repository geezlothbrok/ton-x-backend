import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { apiSchema } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { PAPERS, type PaperName } from '../registration/papers.js';
import { ApprovalsService } from './approvals.service.js';
import { Returns } from '../common/api-schema.js';
import { applicant, applicantList, papersEnding } from './approvals.views.js';

const idParam = new ZodPipe(z.uuid());
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) });
const verdictBody = z.object({
  verdict: z.enum(['ok', 'redo']),
  /** For the licence, roadworthy and insurance: the end date read from the photo. */
  endsOn: z.iso.date().optional(),
});
const sendBackBody = z.object({
  reason: z.enum(['photo', 'expired', 'name', 'truck']),
  message: z.string().max(1000),
});
const endingQuery = z.object({
  days: z.coerce.number().int().min(1).max(60).default(7),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

/** Admin approvals of new drivers (AApprovals, AReview, AReject). */
@ApiTags('admin approvals')
@Controller({ path: 'admin', version: '1' })
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get('approvals')
  @RequirePermission('approvals.view')
  @ApiOperation({ summary: 'Drivers waiting for approval, oldest first' })
  @ApiQuery({ name: 'limit', required: false })
  @Returns(applicantList)
  list(
    @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>,
  ): Promise<z.infer<typeof applicantList>> {
    return this.approvals.list(q.limit);
  }

  @Get('approvals/:id')
  @RequirePermission('approvals.view')
  @ApiOperation({
    summary: 'One applicant with their six papers',
    description:
      'Photo links work for 5 minutes. Opening an applicant is written to the audit log (once per 10 minutes per staff member).',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(applicant)
  detail(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof applicant>> {
    return this.approvals.detail(auth.staff, id, client);
  }

  @Put('approvals/:id/papers/:paper')
  @RequirePermission('approvals.decide')
  @ApiOperation({ summary: '"Looks right" or "Ask for a new photo" for one paper' })
  @ApiParam({ name: 'paper', enum: PAPERS })
  @ApiBody({ schema: apiSchema(verdictBody) })
  @ApiResponse({ status: 409, description: '`ALREADY_DECIDED`' })
  @ApiResponse({ status: 422, description: '`ENDS_ON_NEEDED`, `PAPER_ENDED`, `NO_END_DATE`' })
  @Returns(applicant)
  verdict(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Param('paper', new ZodPipe(z.enum(PAPERS))) paper: PaperName,
    @Body(new ZodPipe(verdictBody)) body: z.infer<typeof verdictBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof applicant>> {
    return this.approvals.verdict(auth.staff, id, paper, body.verdict, body.endsOn, client);
  }

  @Post('approvals/:id/approve')
  @HttpCode(200)
  @RequirePermission('approvals.decide')
  @ApiOperation({ summary: 'Approve the driver (all six papers must look right)' })
  @ApiResponse({ status: 409, description: '`PAPERS_LEFT`, `ALREADY_DECIDED`' })
  @Returns(applicant)
  approve(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof applicant>> {
    return this.approvals.approve(auth.staff, id, client);
  }

  @Post('approvals/:id/send-back')
  @HttpCode(200)
  @RequirePermission('approvals.decide')
  @ApiOperation({ summary: 'Send back with a reason and a message the driver reads' })
  @ApiBody({ schema: apiSchema(sendBackBody) })
  @ApiResponse({ status: 409, description: '`NO_PAPER_MARKED`, `ALREADY_DECIDED`' })
  @ApiResponse({ status: 422, description: '`MESSAGE_NEEDED`' })
  @Returns(applicant)
  sendBack(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Body(new ZodPipe(sendBackBody)) body: z.infer<typeof sendBackBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof applicant>> {
    return this.approvals.sendBack(auth.staff, id, body.reason, body.message, client);
  }

  @Get('papers/ending')
  @RequirePermission('trucks.view')
  @ApiOperation({ summary: 'Papers of approved drivers ending in the next days, soonest first' })
  @ApiQuery({ name: 'days', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @Returns(papersEnding)
  ending(
    @Query(new ZodPipe(endingQuery)) q: z.infer<typeof endingQuery>,
  ): Promise<z.infer<typeof papersEnding>> {
    return this.approvals.papersEnding(q.days, q.limit);
  }
}
