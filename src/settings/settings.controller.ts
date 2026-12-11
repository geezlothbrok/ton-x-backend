import { Body, Controller, Get, Header, Put } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { SettingsService } from './settings.service.js';
import { appConfigView, settingsBody, settingsView, type SettingsBody } from './settings.views.js';

/** Admin Settings (ASettings, D-037). */
@ApiTags('admin settings')
@Controller({ path: 'admin/settings', version: '1' })
export class AdminSettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  @RequirePermission('settings.view')
  @ApiOperation({
    summary: 'Regions, finding a driver, driver fees, discounts, support phone, targets',
  })
  @Returns(settingsView)
  read(): Promise<z.infer<typeof settingsView>> {
    return this.settings.view();
  }

  @Put()
  @RequirePermission('settings.change')
  @ApiOperation({
    summary: 'Save the settings',
    description:
      'Send every value and `basedOn` (the `updatedAt` the page started from). Ranges: first ' +
      'search 1–20 km, seconds to accept 10–60, widest search 5–100 km and more than the ' +
      'first, most discount GH₵ 10–500 (whole numbers), fees due 0 (Sunday) to 6, support ' +
      'phone +233 and 9 digits or null, completed target 50–100 %, pickup wait target ' +
      '5–60 min, second admin needed over GH₵ 0–5,000 (whole numbers), every region listed ' +
      'and at least one on. Dispatch, staff discounts, money changes, the targets, the ' +
      'apps’ support phone and new weekly fee statements use the new values within a few ' +
      'seconds. Every change is in the audit log with the values before and after.',
  })
  @ApiBody({ schema: apiSchema(settingsBody) })
  @ApiResponse({ status: 409, description: '`CHANGED_SINCE` with `by`' })
  @ApiResponse({ status: 422, description: '`INVALID` with `field`, `NO_REGION`' })
  @Returns(settingsView)
  save(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(settingsBody)) body: SettingsBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof settingsView>> {
    return this.settings.save(auth.staff, body, client);
  }
}

/**
 * The phone apps' public config (D-066 follow-up): no sign-in, read-only, a few safe values.
 * Served from the settings copy each API keeps for a few seconds, and cacheable for 5
 * minutes, so it costs nothing per request.
 */
@ApiTags('app config')
@Controller({ path: 'app-config', version: '1' })
export class AppConfigController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  @Header('Cache-Control', 'public, max-age=300')
  @ApiOperation({
    summary: 'Public values the apps use (no sign-in): the support phone',
    description:
      'The support phone from Settings (E.164), or null when it is not set: the app then ' +
      'uses its built-in number. Cacheable for 5 minutes.',
  })
  @Returns(appConfigView)
  async read(): Promise<z.infer<typeof appConfigView>> {
    const { supportPhone } = await this.settings.current();
    return { supportPhone };
  }
}
