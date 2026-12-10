import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AccountDeletionService } from '../accounts/account-deletion.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import {
  agreementsBody,
  customerSettings,
  customerUser,
  placeBody,
  placeView,
  saveProfileBody,
  settingsPatch,
  type PlaceBody,
  type SaveProfileBody,
} from './customer-account.schemas.js';
import { CustomerAccountService } from './customer-account.service.js';

const ok = z.object({ ok: z.literal(true) });

/** The customer app's own account: profile, settings, saved places, agreements, deletion. */
@ApiTags('customer account')
@AppAuth('customer')
@Controller({ path: 'customers/me', version: '1' })
export class CustomerAccountController {
  constructor(
    private readonly account: CustomerAccountService,
    private readonly deletion: AccountDeletionService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'The signed-in customer' })
  @ApiOkResponse({ schema: apiSchema(customerUser) })
  me(@CurrentApp() auth: AppAuthContext) {
    return this.account.me(auth.userId);
  }

  @Post('profile')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Save name, email and who the customer books for (set-up, CEditProfile)',
  })
  @ApiBody({ schema: apiSchema(saveProfileBody) })
  @ApiOkResponse({ schema: apiSchema(customerUser) })
  saveProfile(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(saveProfileBody)) body: SaveProfileBody,
    @Client() client: ClientInfo,
  ) {
    return this.account.saveProfile(auth.userId, body, client);
  }

  @Get('settings')
  @ApiOperation({ summary: 'Notification, sound and language settings' })
  @ApiOkResponse({ schema: apiSchema(customerSettings) })
  settings(@CurrentApp() auth: AppAuthContext) {
    return this.account.settings(auth.userId);
  }

  @Patch('settings')
  @ApiOperation({ summary: 'Change some settings' })
  @ApiBody({ schema: apiSchema(settingsPatch) })
  @ApiOkResponse({ schema: apiSchema(customerSettings) })
  saveSettings(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(settingsPatch)) patch: z.infer<typeof settingsPatch>,
    @Client() client: ClientInfo,
  ) {
    return this.account.saveSettings(auth.userId, patch, client);
  }

  @Get('places')
  @ApiOperation({ summary: 'Saved places (home, work, shop, named)' })
  @ApiOkResponse({ schema: apiSchema(z.array(placeView)) })
  places(@CurrentApp() auth: AppAuthContext) {
    return this.account.places(auth.userId);
  }

  @Put('places')
  @ApiOperation({ summary: 'Add or change a saved place' })
  @ApiBody({ schema: apiSchema(placeBody) })
  @ApiOkResponse({ schema: apiSchema(placeView) })
  @ApiResponse({ status: 409, description: '`TOO_MANY_PLACES {most}`' })
  savePlace(@CurrentApp() auth: AppAuthContext, @Body(new ZodPipe(placeBody)) body: PlaceBody) {
    return this.account.savePlace(auth.userId, body);
  }

  @Delete('places/:id')
  @ApiOperation({ summary: 'Remove a saved place' })
  @ApiOkResponse({ schema: apiSchema(ok) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND` (also for other people’s places)' })
  deletePlace(@CurrentApp() auth: AppAuthContext, @Param('id') id: string) {
    return this.account.deletePlace(auth.userId, id);
  }

  @Post('agreements')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record the policy versions agreed to ("Before you book")' })
  @ApiBody({ schema: apiSchema(agreementsBody) })
  @ApiOkResponse({ schema: apiSchema(ok) })
  @ApiResponse({ status: 422, description: '`UNKNOWN_POLICY {policyId}`' })
  agree(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(agreementsBody)) body: z.infer<typeof agreementsBody>,
    @Client() client: ClientInfo,
  ) {
    return this.account.agree(auth.userId, body.documents, client);
  }

  @Delete()
  @ApiOperation({
    summary: 'Delete the customer account',
    description:
      'Removes the customer side. If the same number is also a driver, the driver account stays; otherwise the phone number is erased and every session ends.',
  })
  @ApiOkResponse({ schema: apiSchema(ok) })
  async remove(@CurrentApp() auth: AppAuthContext, @Client() client: ClientInfo) {
    await this.deletion.deleteSide(auth.userId, 'customer', client);
    return { ok: true as const };
  }
}
