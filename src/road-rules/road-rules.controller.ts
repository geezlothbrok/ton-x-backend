import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema, okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { RoadRulesService } from './road-rules.service.js';
import {
  driverRoadRuleList,
  roadRule,
  roadRuleList,
  ruleBody,
  type RuleBody,
} from './road-rules.views.js';

const idParam = new ZodPipe(z.string().regex(/^[a-z0-9-]{1,64}$/));

const PUBLISH_DOC =
  'Every field is required: the plain summary and what drivers should do (600 characters ' +
  'each), applies to and title (80), penalty (120), the day it is in force from ' +
  '(YYYY-MM-DD) and the official source, an https page on a gov.gh site (DVLA, Ghana ' +
  'Highway Authority). With `mustConfirm` every driver confirms this version again and each ' +
  'approved driver gets a `road_rule` notification. Audited with the values before and after.';

/** Admin Road rules (ARules, ARuleEdit; D-037). */
@ApiTags('admin road rules')
@Controller({ path: 'admin/road-rules', version: '1' })
export class AdminRoadRulesController {
  constructor(private readonly rules: RoadRulesService) {}

  @Get()
  @RequirePermission('rules.view')
  @ApiOperation({ summary: 'Every road rule, newest first, with how many drivers confirmed it' })
  @Returns(roadRuleList)
  list(): Promise<z.infer<typeof roadRuleList>> {
    return this.rules.list();
  }

  @Get(':id')
  @RequirePermission('rules.view')
  @ApiOperation({ summary: 'One road rule' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(roadRule)
  one(@Param('id', idParam) id: string): Promise<z.infer<typeof roadRule>> {
    return this.rules.one(id);
  }

  @Post()
  @HttpCode(200)
  @RequirePermission('rules.change')
  @ApiOperation({ summary: 'Add and publish a road rule', description: PUBLISH_DOC })
  @ApiBody({ schema: apiSchema(ruleBody) })
  @ApiResponse({ status: 422, description: '`INVALID` with `field`, `NOT_OFFICIAL`' })
  @Returns(roadRule)
  add(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(ruleBody)) body: RuleBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof roadRule>> {
    return this.rules.publish(auth.staff, null, body, client);
  }

  @Put(':id')
  @RequirePermission('rules.change')
  @ApiOperation({
    summary: 'Publish a new version of a road rule (stand-in wording becomes official)',
    description: PUBLISH_DOC,
  })
  @ApiBody({ schema: apiSchema(ruleBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 422, description: '`INVALID` with `field`, `NOT_OFFICIAL`' })
  @Returns(roadRule)
  publish(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Body(new ZodPipe(ruleBody)) body: RuleBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof roadRule>> {
    return this.rules.publish(auth.staff, id, body, client);
  }
}

/** The driver app's road rules (DRules, DRule; D-026). Open to every driver account. */
@ApiTags('driver road rules')
@AppAuth('driver')
@Controller({ path: 'drivers/me/road-rules', version: '1' })
export class DriverRoadRulesController {
  constructor(private readonly rules: RoadRulesService) {}

  @Get()
  @ApiOperation({
    summary: 'Every road rule, newest first; `isNew` until the driver confirms this version',
  })
  @Returns(driverRoadRuleList)
  list(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof driverRoadRuleList>> {
    return this.rules.forDriver(auth.userId);
  }

  @Post(':id/read')
  @HttpCode(200)
  @ApiOperation({ summary: '"I have read this": records the version the driver read' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(okResult)
  async read(
    @CurrentApp() auth: AppAuthContext,
    @Param('id', idParam) id: string,
  ): Promise<z.infer<typeof okResult>> {
    await this.rules.markRead(auth.userId, id);
    return { ok: true };
  }
}
