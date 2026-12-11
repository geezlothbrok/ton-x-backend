import { Body, Controller, Delete, Get, Patch } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AccountDeletionService } from '../accounts/account-deletion.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema, okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import {
  driverProfile,
  driverProfilePatch,
  driverSettings,
  driverSettingsPatch,
  type DriverProfilePatch,
} from './driver-account.schemas.js';
import { DriverAccountService } from './driver-account.service.js';

/** The driver app's own account: profile, settings and deletion. */
@ApiTags('driver account')
@AppAuth('driver')
@Controller({ path: 'drivers/me', version: '1' })
export class DriverAccountController {
  constructor(
    private readonly account: DriverAccountService,
    private readonly deletion: AccountDeletionService,
  ) {}

  @Get('profile')
  @ApiOperation({ summary: 'Name, phone, city and emergency contact' })
  @Returns(driverProfile)
  profile(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof driverProfile>> {
    return this.account.profile(auth.userId);
  }

  @Patch('profile')
  @ApiOperation({ summary: 'Change the city or the emergency contact' })
  @ApiBody({ schema: apiSchema(driverProfilePatch) })
  @Returns(driverProfile)
  saveProfile(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(driverProfilePatch)) patch: DriverProfilePatch,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof driverProfile>> {
    return this.account.saveProfile(auth.userId, patch, client);
  }

  @Get('settings')
  @ApiOperation({ summary: 'Ring, directions, notification and language settings' })
  @Returns(driverSettings)
  settings(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof driverSettings>> {
    return this.account.settings(auth.userId);
  }

  @Patch('settings')
  @ApiOperation({ summary: 'Change some settings' })
  @ApiBody({ schema: apiSchema(driverSettingsPatch) })
  @Returns(driverSettings)
  saveSettings(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(driverSettingsPatch)) patch: z.infer<typeof driverSettingsPatch>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof driverSettings>> {
    return this.account.saveSettings(auth.userId, patch, client);
  }

  @Delete()
  @ApiOperation({
    summary: 'Delete the driver account',
    description:
      'Removes the driver side; a customer account on the same number stays. Loads the driver took go back to other drivers (D-051). TON X fees owed must be paid first (D-055). Finished trips stay for the records and the customers\' history, shown as "Former driver" (D-055 item 11).',
  })
  @ApiResponse({
    status: 409,
    description:
      '`ON_TRIP` (from arriving at a pickup until the cash is confirmed), `FEES_OWED` with `amount`',
  })
  @Returns(okResult)
  async remove(
    @CurrentApp() auth: AppAuthContext,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof okResult>> {
    await this.deletion.deleteSide(auth.userId, 'driver', client);
    return { ok: true as const };
  }
}
