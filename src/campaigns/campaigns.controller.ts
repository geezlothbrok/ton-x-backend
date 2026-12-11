import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { BirthdaysService } from './birthdays.service.js';
import { CampaignRunner } from './campaign-runner.js';
import {
  audienceBody,
  calendarView,
  campaignBody,
  campaignView,
  countView,
  greetingBody,
  greetingView,
  occasionBody,
  occasionDateBody,
  occasionView,
  reasonBody,
  resultsView,
  type AudienceBody,
  type CampaignBody,
  type GreetingBody,
  type OccasionBody,
  type OccasionDateBody,
} from './campaigns.schemas.js';
import { CampaignsService } from './campaigns.service.js';
import { OccasionsService } from './occasions.service.js';

const ok = z.object({ ok: z.literal(true) });
const yearQuery = z.coerce.number().int().min(2000).max(2100);

/** The occasions calendar (ACalendar). */
@ApiTags('admin campaigns')
@Controller({ path: 'admin/occasions', version: '1' })
export class OccasionsController {
  constructor(private readonly occasions: OccasionsService) {}

  @Get()
  @RequirePermission('campaigns.view')
  @ApiOperation({ summary: 'Every occasion and where each falls in a year (default: this year)' })
  @Returns(calendarView)
  calendar(@Query('year') year?: string): Promise<z.infer<typeof calendarView>> {
    const y = year ? yearQuery.parse(year) : new Date().getUTCFullYear();
    return this.occasions.calendar(y);
  }

  @Post()
  @RequirePermission('campaigns.occasions')
  @ApiOperation({ summary: 'Add an occasion (a festival, a TON X event…)' })
  @ApiBody({ schema: apiSchema(occasionBody) })
  @ApiResponse({ status: 422, description: '`INVALID` with `field`' })
  @Returns(occasionView)
  create(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(occasionBody)) body: OccasionBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof occasionView>> {
    return this.occasions.create(auth.staff, body, client);
  }

  @Put(':id')
  @RequirePermission('campaigns.occasions')
  @ApiOperation({ summary: 'Change an occasion' })
  @ApiBody({ schema: apiSchema(occasionBody) })
  @Returns(occasionView)
  update(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(occasionBody)) body: OccasionBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof occasionView>> {
    return this.occasions.update(auth.staff, id, body, client);
  }

  @Post(':id/dates')
  @HttpCode(200)
  @RequirePermission('campaigns.occasions')
  @ApiOperation({
    summary: 'Confirm or enter the day for a year',
    description:
      'Replaces the worked-out day for that year. Needed before a campaign is scheduled on an uncertain day.',
  })
  @ApiBody({ schema: apiSchema(occasionDateBody) })
  @Returns(ok)
  confirm(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(occasionDateBody)) body: OccasionDateBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof ok>> {
    return this.occasions.confirmDay(auth.staff, id, body, client);
  }

  @Post(':id/hide')
  @HttpCode(200)
  @RequirePermission('campaigns.occasions')
  @ApiOperation({ summary: 'Hide an occasion from the calendar' })
  @Returns(occasionView)
  hide(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof occasionView>> {
    return this.occasions.archive(auth.staff, id, true, client);
  }

  @Post(':id/show')
  @HttpCode(200)
  @RequirePermission('campaigns.occasions')
  @ApiOperation({ summary: 'Show a hidden occasion again' })
  @Returns(occasionView)
  show(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof occasionView>> {
    return this.occasions.archive(auth.staff, id, false, client);
  }
}

const NOT_NOW = '`NOT_ALLOWED_NOW` / `NOT_EDITABLE` / `NOT_WAITING` with `status`';

/** Campaign manager and results (ACampaigns, ACampaign, ACampaignResults). */
@ApiTags('admin campaigns')
@Controller({ path: 'admin/campaigns', version: '1' })
export class CampaignsController {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly runner: CampaignRunner,
  ) {}

  @Get()
  @RequirePermission('campaigns.view')
  @ApiOperation({ summary: 'Campaigns, newest first' })
  @Returns(z.array(campaignView))
  list(): Promise<z.infer<typeof campaignView>[]> {
    return this.campaigns.list();
  }

  @Post('count')
  @HttpCode(200)
  @RequirePermission('campaigns.view')
  @ApiOperation({
    summary: 'Count an audience',
    description:
      'Worked out on the server from who is in the audience and who turned marketing on for the channel.',
  })
  @ApiBody({ schema: apiSchema(audienceBody) })
  @Returns(countView)
  count(@Body(new ZodPipe(audienceBody)) body: AudienceBody): Promise<z.infer<typeof countView>> {
    return this.campaigns.count(body);
  }

  @Get(':id')
  @RequirePermission('campaigns.view')
  @ApiOperation({ summary: 'One campaign' })
  @Returns(campaignView)
  one(@Param('id', ParseUUIDPipe) id: string): Promise<z.infer<typeof campaignView>> {
    return this.campaigns.one(id);
  }

  @Post()
  @RequirePermission('campaigns.change')
  @ApiOperation({ summary: 'Save a new campaign as a draft' })
  @ApiBody({ schema: apiSchema(campaignBody) })
  @ApiResponse({
    status: 422,
    description: '`INVALID`, `ENDS_BEFORE_START`, `TOO_LONG`, `ALREADY_ENDED` with `field`',
  })
  @ApiResponse({ status: 409, description: '`PROMO_ENDED`, `PROMO_TAKEN`, `PROMO_ALREADY_USED`' })
  @Returns(campaignView)
  create(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(campaignBody)) body: CampaignBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof campaignView>> {
    return this.campaigns.create(auth.staff, body, client);
  }

  @Put(':id')
  @RequirePermission('campaigns.change')
  @ApiOperation({ summary: 'Change a draft' })
  @ApiBody({ schema: apiSchema(campaignBody) })
  @ApiResponse({ status: 409, description: NOT_NOW })
  @Returns(campaignView)
  update(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(campaignBody)) body: CampaignBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof campaignView>> {
    return this.campaigns.update(auth.staff, id, body, client);
  }

  @Post(':id/submit')
  @HttpCode(200)
  @RequirePermission('campaigns.launch')
  @ApiOperation({
    summary: 'Schedule (or send now when it starts now)',
    description:
      'Waits for a second person when it goes to everyone, to over 1,000 people or gives a big discount.',
  })
  @ApiResponse({
    status: 409,
    description: `${NOT_NOW}, \`NOBODY_ELIGIBLE\`, \`OCCASION_UNCONFIRMED\`, \`PROMO_ENDED\``,
  })
  @Returns(campaignView)
  async submit(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof campaignView>> {
    const c = await this.campaigns.submit(auth.staff, id, client);
    void this.runner.kick();
    return c;
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermission('campaigns.approve')
  @ApiOperation({ summary: 'Approve a campaign waiting for approval (not one you submitted)' })
  @ApiResponse({ status: 403, description: '`SAME_PERSON`' })
  @Returns(campaignView)
  async approve(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof campaignView>> {
    const c = await this.campaigns.approve(auth.staff, id, client);
    void this.runner.kick();
    return c;
  }

  @Post(':id/send-back')
  @HttpCode(200)
  @RequirePermission('campaigns.approve')
  @ApiOperation({ summary: 'Send a campaign back to draft, with a reason' })
  @ApiBody({ schema: apiSchema(reasonBody) })
  @Returns(campaignView)
  sendBack(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reasonBody)) body: z.infer<typeof reasonBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof campaignView>> {
    return this.campaigns.sendBack(auth.staff, id, body.reason, client);
  }

  @Post(':id/pause')
  @HttpCode(200)
  @RequirePermission('campaigns.launch')
  @ApiOperation({ summary: 'Pause a scheduled or sending campaign' })
  @ApiResponse({ status: 409, description: NOT_NOW })
  @Returns(campaignView)
  pause(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof campaignView>> {
    return this.campaigns.pause(auth.staff, id, client);
  }

  @Post(':id/resume')
  @HttpCode(200)
  @RequirePermission('campaigns.launch')
  @ApiOperation({ summary: 'Resume a paused campaign' })
  @ApiResponse({ status: 409, description: `${NOT_NOW}, \`ALREADY_ENDED\`` })
  @Returns(campaignView)
  async resume(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof campaignView>> {
    const c = await this.campaigns.resume(auth.staff, id, client);
    void this.runner.kick();
    return c;
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('campaigns.launch')
  @ApiOperation({ summary: 'Cancel a campaign that has not finished, with a reason' })
  @ApiBody({ schema: apiSchema(reasonBody) })
  @ApiResponse({ status: 409, description: NOT_NOW })
  @Returns(campaignView)
  cancel(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reasonBody)) body: z.infer<typeof reasonBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof campaignView>> {
    return this.campaigns.cancel(auth.staff, id, body.reason, client);
  }

  @Get(':id/results')
  @RequirePermission('campaigns.view')
  @ApiOperation({
    summary: 'How a campaign did: given, sent, failed, code uses (opens are not measured)',
  })
  @Returns(resultsView)
  results(@Param('id', ParseUUIDPipe) id: string): Promise<z.infer<typeof resultsView>> {
    return this.campaigns.results(id);
  }

  @Get(':id/results.csv')
  @RequirePermission('campaigns.export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="campaign-results.csv"')
  @Header('Cache-Control', 'no-store')
  @ApiProduces('text/csv')
  @ApiResponse({ status: 200, description: 'CSV text', schema: { type: 'string' } })
  @ApiOperation({
    summary: 'The results as CSV (counts only, no personal details); recorded in the audit log',
  })
  exportCsv(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Client() client: ClientInfo,
  ): Promise<string> {
    return this.campaigns.exportCsv(auth.staff, id, client);
  }
}

/** Birthday greetings (ABirthdays). */
@ApiTags('admin campaigns')
@Controller({ path: 'admin/birthdays', version: '1' })
export class BirthdaysController {
  constructor(private readonly birthdays: BirthdaysService) {}

  @Get()
  @RequirePermission('campaigns.view')
  @ApiOperation({ summary: 'The customer and driver birthday greetings, with counts' })
  @Returns(z.array(greetingView))
  list(): Promise<z.infer<typeof greetingView>[]> {
    return this.birthdays.list();
  }

  @Put(':app')
  @RequirePermission('campaigns.launch')
  @ApiOperation({ summary: 'Change a birthday greeting, or turn it on or off' })
  @ApiBody({ schema: apiSchema(greetingBody) })
  @Returns(greetingView)
  save(
    @CurrentStaff() auth: StaffWithSession,
    @Param('app', new ZodPipe(z.enum(['customer', 'driver']))) app: 'customer' | 'driver',
    @Body(new ZodPipe(greetingBody)) body: GreetingBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof greetingView>> {
    return this.birthdays.save(auth.staff, app, body, client);
  }
}
