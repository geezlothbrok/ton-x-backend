import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { AdminComplaintsService } from './admin-complaints.service.js';
import {
  assignBody,
  categoryBody,
  categoryChange,
  complaintCategory,
  complaintDetail,
  complaintList,
  complaintQuery,
  evidenceOpen,
  flagBody,
  holdBody,
  levelBody,
  noteBody,
  plateResult,
  repeatIssues,
  reviewBody,
  reviewDetail,
  reviewRow,
  reviewsQuery,
  staffMessageBody,
  statusBody,
  type ComplaintQuery,
  type ReviewBody,
  type StatusBody,
} from './complaints.schemas.js';
import { ReviewsService } from './reviews.service.js';

type Detail = z.infer<typeof complaintDetail>;
type Categories = z.infer<typeof complaintCategory>[];

const ID_NOTE = 'The complaint’s id, or the reference people quote ("1187").';

/** The complaints desk (Spec §19 B–F, D-018, D-036, D-060). */
@ApiTags('admin complaints')
@Controller({ path: 'admin/complaints', version: '1' })
export class AdminComplaintsController {
  constructor(private readonly desk: AdminComplaintsService) {}

  @Get()
  @RequirePermission('complaints.view')
  @ApiOperation({ summary: 'Complaints, newest first, with the overview numbers' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['open', 'new', 'waiting', 'escalated', 'finished', 'all'],
  })
  @ApiQuery({ name: 'category', required: false, description: 'A category id, or "all"' })
  @ApiQuery({ name: 'from', required: false, enum: ['all', 'customer', 'driver'] })
  @ApiQuery({ name: 'about', required: false, description: 'Only complaints about this person' })
  @ApiQuery({ name: 'q', required: false, description: 'Number, name, trip, title or category' })
  @ApiQuery({ name: 'limit', required: false })
  @Returns(complaintList)
  list(
    @Query(new ZodPipe(complaintQuery)) q: ComplaintQuery,
  ): Promise<z.infer<typeof complaintList>> {
    return this.desk.list(q);
  }

  // Before ':id', so "repeat" is not read as one.
  @Get('repeat')
  @RequirePermission('complaints.view')
  @ApiOperation({
    summary: 'Repeat issues: people with more than one complaint in 90 days, and categories in 30',
  })
  @Returns(repeatIssues)
  repeat(): Promise<z.infer<typeof repeatIssues>> {
    return this.desk.repeat();
  }

  @Get(':id')
  @RequirePermission('complaints.view')
  @ApiOperation({
    summary: 'One complaint, with what the viewer may do next (`next`)',
    description: ID_NOTE,
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(complaintDetail)
  one(@CurrentStaff() auth: StaffWithSession, @Param('id') id: string): Promise<Detail> {
    return this.desk.detail(auth.staff, id);
  }

  @Post(':id/assign')
  @HttpCode(200)
  @RequirePermission('complaints.handle')
  @ApiOperation({ summary: 'Take the complaint or give it to someone; a new one becomes Received' })
  @ApiBody({ schema: apiSchema(assignBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`FINISHED`' })
  @ApiResponse({ status: 422, description: '`NOT_A_HANDLER`' })
  @Returns(complaintDetail)
  assign(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(assignBody)) body: z.infer<typeof assignBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.assign(auth.staff, id, body.adminId, client);
  }

  @Post(':id/status')
  @HttpCode(200)
  @RequirePermission('complaints.handle')
  @ApiOperation({
    summary: 'Move the complaint to one of the `next` steps, with the note the step needs',
    description:
      'A `to_person` note is sent to the person who complained (message and notification). An escalated complaint needs complaints.escalated. `basedOn` is the `updatedAt` the admin was looking at.',
  })
  @ApiBody({ schema: apiSchema(statusBody) })
  @ApiResponse({
    status: 403,
    description: '`NOT_ALLOWED` (escalated: needs complaints.escalated)',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`CHANGED_SINCE`, `WRONG_STATUS` with `status`' })
  @ApiResponse({ status: 422, description: '`NOTE_NEEDED`' })
  @Returns(complaintDetail)
  status(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(statusBody)) body: StatusBody,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.status(auth.staff, id, body, client);
  }

  @Post(':id/messages')
  @HttpCode(200)
  @RequirePermission('complaints.handle')
  @ApiOperation({
    summary: 'Write to the person who complained, the person it is about, or both',
    description: 'Each person gets a `complaint_update` notification.',
  })
  @ApiBody({ schema: apiSchema(staffMessageBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`FINISHED` (closed)' })
  @ApiResponse({ status: 422, description: '`TEXT_NEEDED`, `NOBODY_THERE`' })
  @Returns(complaintDetail)
  message(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(staffMessageBody)) body: z.infer<typeof staffMessageBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.message(auth.staff, id, body, client);
  }

  @Post(':id/notes')
  @HttpCode(200)
  @RequirePermission('complaints.handle')
  @ApiOperation({ summary: 'A team-only note' })
  @ApiBody({ schema: apiSchema(noteBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 422, description: '`TEXT_NEEDED`' })
  @Returns(complaintDetail)
  note(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(noteBody)) body: z.infer<typeof noteBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.note(auth.staff, id, body.text, client);
  }

  @Put(':id/level')
  @RequirePermission('complaints.handle')
  @ApiOperation({ summary: 'Mark urgent or normal' })
  @ApiBody({ schema: apiSchema(levelBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(complaintDetail)
  level(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(levelBody)) body: z.infer<typeof levelBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.level(auth.staff, id, body.urgent, client);
  }

  @Post(':id/evidence/open')
  @HttpCode(200)
  @RequirePermission('complaints.evidence')
  @ApiOperation({
    summary: 'Links to the photos that work for 5 minutes; every opening is a security record',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(evidenceOpen)
  openEvidence(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof evidenceOpen>> {
    return this.desk.openEvidence(auth.staff, id, client);
  }

  @Post(':id/hold')
  @HttpCode(200)
  @RequirePermission('complaints.view')
  @ApiOperation({
    summary: 'Place a legal hold (owners only): the complaint and its evidence are kept',
    description:
      'Stops the deletion 21 days after the complaint is finished (D-088). Recorded in the audit log with the reason.',
  })
  @ApiBody({ schema: apiSchema(holdBody) })
  @ApiResponse({ status: 403, description: '`NOT_ALLOWED` (not an owner)' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_HELD`' })
  @ApiResponse({ status: 422, description: '`REASON_NEEDED`' })
  @Returns(complaintDetail)
  hold(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(holdBody)) body: z.infer<typeof holdBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.hold(auth.staff, id, true, body.reason, client);
  }

  @Post(':id/hold/lift')
  @HttpCode(200)
  @RequirePermission('complaints.view')
  @ApiOperation({
    summary: 'Lift the legal hold (owners only); the 21 days count from the last change',
  })
  @ApiBody({ schema: apiSchema(holdBody) })
  @ApiResponse({ status: 403, description: '`NOT_ALLOWED` (not an owner)' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`NOT_HELD`' })
  @ApiResponse({ status: 422, description: '`REASON_NEEDED`' })
  @Returns(complaintDetail)
  liftHold(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(holdBody)) body: z.infer<typeof holdBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.hold(auth.staff, id, false, body.reason, client);
  }

  @Post(':id/flag-truck')
  @HttpCode(200)
  @RequirePermission('complaints.handle')
  @ApiOperation({ summary: 'Flag the trip’s truck (else the driver’s) for checking' })
  @ApiBody({ schema: apiSchema(flagBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_FLAGGED`' })
  @ApiResponse({ status: 422, description: '`NO_TRUCK`, `REASON_NEEDED`' })
  @Returns(complaintDetail)
  flagTruck(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(flagBody)) body: z.infer<typeof flagBody>,
    @Client() client: ClientInfo,
  ): Promise<Detail> {
    return this.desk.flagTruck(auth.staff, id, body.reason, client);
  }
}

/** "Clear flag" on a truck, from a complaint or the driver page. */
@ApiTags('admin complaints')
@Controller({ path: 'admin/trucks', version: '1' })
export class AdminTruckFlagsController {
  constructor(private readonly desk: AdminComplaintsService) {}

  @Delete(':plate/flag')
  @RequirePermission('complaints.handle')
  @ApiOperation({ summary: 'Clear a truck’s flag (kept as history)' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND` (no open flag)' })
  @Returns(plateResult)
  clear(
    @CurrentStaff() auth: StaffWithSession,
    @Param('plate') plate: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof plateResult>> {
    return this.desk.clearFlag(auth.staff, plate, client);
  }
}

/** Complaint categories per role (Spec §19 C). */
@ApiTags('admin complaints')
@Controller({ path: 'admin/complaint-categories', version: '1' })
export class AdminComplaintCategoriesController {
  constructor(private readonly desk: AdminComplaintsService) {}

  @Get()
  @RequirePermission('complaints.view')
  @ApiOperation({ summary: 'Every category, with complaints in the last 90 days' })
  @Returns(z.array(complaintCategory))
  list(): Promise<Categories> {
    return this.desk.categories();
  }

  @Post()
  @HttpCode(200)
  @RequirePermission('complaints.categories')
  @ApiOperation({ summary: 'Add a category (offered before "Something else")' })
  @ApiBody({ schema: apiSchema(categoryBody) })
  @ApiResponse({ status: 409, description: '`NAME_TAKEN`' })
  @ApiResponse({ status: 422, description: '`LABEL_NEEDED`' })
  @Returns(z.array(complaintCategory))
  add(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(categoryBody)) body: z.infer<typeof categoryBody>,
    @Client() client: ClientInfo,
  ): Promise<Categories> {
    return this.desk.addCategory(auth.staff, body, client);
  }

  @Patch(':id')
  @RequirePermission('complaints.categories')
  @ApiOperation({ summary: 'Start new complaints as urgent or not; hide or show in the apps' })
  @ApiBody({ schema: apiSchema(categoryChange) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`KEEP_OTHER` ("Something else" cannot be hidden)' })
  @Returns(z.array(complaintCategory))
  change(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(categoryChange)) body: z.infer<typeof categoryChange>,
    @Client() client: ClientInfo,
  ): Promise<Categories> {
    return this.desk.changeCategory(auth.staff, id, body, client);
  }
}

/** Review moderation (Spec §19 B, D-018: never removed silently). */
@ApiTags('admin complaints')
@Controller({ path: 'admin/reviews', version: '1' })
export class AdminReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Get()
  @RequirePermission('complaints.view')
  @ApiOperation({ summary: 'Reviews to check (held or reported), hidden ones, or all' })
  @ApiQuery({ name: 'state', required: false, enum: ['to_check', 'hidden', 'all'] })
  @Returns(z.array(reviewRow))
  list(
    @Query(new ZodPipe(reviewsQuery)) q: z.infer<typeof reviewsQuery>,
  ): Promise<z.infer<typeof reviewRow>[]> {
    return this.reviews.list(q.state);
  }

  @Get(':id')
  @RequirePermission('complaints.view')
  @ApiOperation({ summary: 'One review, with its moderation history' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(reviewDetail)
  one(@Param('id') id: string): Promise<z.infer<typeof reviewDetail>> {
    return this.reviews.one(id);
  }

  @Post(':id/decision')
  @HttpCode(200)
  @RequirePermission('complaints.moderate')
  @ApiOperation({
    summary: 'Show, keep (answers the reports) or hide, with a reason',
    description:
      'Hiding needs a reason (and a note for "other"); showing a hidden review needs a note.',
  })
  @ApiBody({ schema: apiSchema(reviewBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_DECIDED` with `state`' })
  @ApiResponse({ status: 422, description: '`REASON_NEEDED`, `NOTE_NEEDED`' })
  @Returns(reviewDetail)
  decide(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Body(new ZodPipe(reviewBody)) body: ReviewBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof reviewDetail>> {
    return this.reviews.decide(auth.staff, id, body, client);
  }
}
