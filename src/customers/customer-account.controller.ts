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
  Req,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { AccountDeletionService } from '../accounts/account-deletion.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { MAX_PHOTO_BYTES, readPhoto } from '../storage/photo.js';
import {
  agreementsBody,
  customerSettings,
  customerUser,
  placeBody,
  placeView,
  recentPlaceView,
  referralView,
  saveProfileBody,
  settingsPatch,
  type PlaceBody,
  type SaveProfileBody,
} from './customer-account.schemas.js';
import { CustomerAccountService } from './customer-account.service.js';
import { ReferralsService } from './referrals.service.js';

const ok = z.object({ ok: z.literal(true) });

/** The customer app's own account: profile, settings, saved places, agreements, deletion. */
@ApiTags('customer account')
@AppAuth('customer')
@Controller({ path: 'customers/me', version: '1' })
export class CustomerAccountController {
  constructor(
    private readonly account: CustomerAccountService,
    private readonly deletion: AccountDeletionService,
    private readonly referrals: ReferralsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'The signed-in customer' })
  @Returns(customerUser)
  me(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof customerUser>> {
    return this.account.me(auth.userId);
  }

  @Post('profile')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Save name, email and who the customer books for (set-up, CEditProfile)',
  })
  @ApiBody({ schema: apiSchema(saveProfileBody) })
  @Returns(customerUser)
  @ApiResponse({
    status: 422,
    description: '`INVITE_CODE_UNKNOWN`, `OWN_INVITE_CODE` (both with `field: "inviteCode"`)',
  })
  @ApiResponse({
    status: 409,
    description:
      '`INVITE_ALREADY_USED` (another code was credited already), `INVITE_TOO_LATE` (after the first booking)',
  })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS`: 10 invite codes an hour' })
  saveProfile(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(saveProfileBody)) body: SaveProfileBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof customerUser>> {
    return this.account.saveProfile(auth.userId, body, client);
  }

  @Put('photo')
  @ApiOperation({
    summary: 'Change photo (CEditProfile): the photo drivers see when they come',
    description: `The body is the photo itself (JPEG or PNG, at most ${MAX_PHOTO_BYTES / 1024 / 1024} MB), checked by its bytes; its location and phone details are removed (D-101). Replaces the last photo. Answers the customer with a short-lived \`photoUrl\`.`,
  })
  @ApiConsumes('image/jpeg', 'image/png')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 413, description: '`PHOTO_TOO_LARGE`' })
  @ApiResponse({ status: 415, description: '`PHOTO_TYPE`' })
  @ApiResponse({ status: 422, description: '`NOT_A_PHOTO`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_UPLOADS`: 10 an hour' })
  @Returns(customerUser)
  async setPhoto(
    @CurrentApp() auth: AppAuthContext,
    @Req() req: Request,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof customerUser>> {
    await this.account.beforePhoto(auth.userId);
    return this.account.setPhoto(auth.userId, await readPhoto(req), client);
  }

  @Delete('photo')
  @ApiOperation({ summary: 'Remove photo: drivers see the initials again' })
  @Returns(customerUser)
  removePhoto(
    @CurrentApp() auth: AppAuthContext,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof customerUser>> {
    return this.account.removePhoto(auth.userId, client);
  }

  @Get('settings')
  @ApiOperation({ summary: 'Notification, sound and language settings' })
  @Returns(customerSettings)
  settings(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof customerSettings>> {
    return this.account.settings(auth.userId);
  }

  @Patch('settings')
  @ApiOperation({ summary: 'Change some settings' })
  @ApiBody({ schema: apiSchema(settingsPatch) })
  @Returns(customerSettings)
  saveSettings(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(settingsPatch)) patch: z.infer<typeof settingsPatch>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof customerSettings>> {
    return this.account.saveSettings(auth.userId, patch, client);
  }

  @Get('places')
  @ApiOperation({ summary: 'Saved places (home, work, shop, named)' })
  @Returns(z.array(placeView))
  places(@CurrentApp() auth: AppAuthContext) {
    return this.account.places(auth.userId);
  }

  @Get('places/recent')
  @ApiOperation({
    summary: 'Recent pickups and drop-offs, not already saved (CRoute "Saved and recent")',
    description: 'Up to 5, newest first, from the customer’s own last 20 bookings.',
  })
  @Returns(z.array(recentPlaceView))
  recentPlaces(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof recentPlaceView>[]> {
    return this.account.recentPlaces(auth.userId);
  }

  @Put('places')
  @ApiOperation({ summary: 'Add or change a saved place' })
  @ApiBody({ schema: apiSchema(placeBody) })
  @Returns(placeView)
  @ApiResponse({ status: 409, description: '`TOO_MANY_PLACES {most}`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS` (60 place changes an hour)' })
  savePlace(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(placeBody)) body: PlaceBody,
  ): Promise<z.infer<typeof placeView>> {
    return this.account.savePlace(auth.userId, body);
  }

  @Delete('places/:id')
  @ApiOperation({ summary: 'Remove a saved place' })
  @Returns(ok)
  @ApiResponse({ status: 404, description: '`NOT_FOUND` (also for other people’s places)' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS` (60 place changes an hour)' })
  deletePlace(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
  ): Promise<z.infer<typeof ok>> {
    return this.account.deletePlace(auth.userId, id);
  }

  @Get('referral')
  @ApiOperation({
    summary: 'The customer’s invite code and how many people joined with it (CInvite)',
    description:
      'The code is made on the first call and never changes. No reward is decided yet, so `reward` is null.',
  })
  @Returns(referralView)
  referral(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof referralView>> {
    return this.referrals.mine(auth.userId);
  }

  @Post('agreements')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record the policy versions agreed to ("Before you book")' })
  @ApiBody({ schema: apiSchema(agreementsBody) })
  @Returns(ok)
  @ApiResponse({ status: 422, description: '`UNKNOWN_POLICY {policyId}`' })
  agree(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(agreementsBody)) body: z.infer<typeof agreementsBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof ok>> {
    return this.account.agree(auth.userId, body.documents, client);
  }

  @Delete()
  @ApiOperation({
    summary: 'Delete the customer account',
    description:
      'Removes the customer side. If the same number is also a driver, the driver account stays; otherwise the phone number is erased and every session ends.',
  })
  @Returns(ok)
  async remove(
    @CurrentApp() auth: AppAuthContext,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof ok>> {
    await this.deletion.deleteSide(auth.userId, 'customer', client);
    return { ok: true as const };
  }
}
