import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import {
  checkBody,
  customerPromo,
  promoBody,
  promoView,
  stopBody,
  type CheckBody,
  type PromoBody,
} from './promos.schemas.js';
import { PromosService } from './promos.service.js';

/** Promo codes in the customer app (CPromo, EPromo). */
@ApiTags('booking')
@AppAuth('customer')
@Controller({ version: '1' })
export class CustomerPromosController {
  constructor(private readonly promos: PromosService) {}

  @Get('customers/me/promos')
  @ApiOperation({ summary: 'Codes the customer can still use ("Your codes")' })
  @Returns(z.array(customerPromo))
  mine(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof customerPromo>[]> {
    return this.promos.mine(auth.userId);
  }

  @Post('promos/check')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Check a code',
    description:
      'With `quoteId` and `truckTypeId` the discount is for that booking. The booking checks the code again.',
  })
  @ApiBody({ schema: apiSchema(checkBody) })
  @ApiResponse({ status: 404, description: '`PROMO_UNKNOWN`' })
  @ApiResponse({ status: 409, description: '`PROMO_USED`, `PROMO_FIRST_TRIP`' })
  @ApiResponse({ status: 410, description: '`PROMO_ENDED` with `endedOn`' })
  @ApiResponse({ status: 422, description: '`PROMO_NOT_FOR_TRUCK` with `worksOn`' })
  @Returns(customerPromo)
  check(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(checkBody)) body: CheckBody,
  ): Promise<z.infer<typeof customerPromo>> {
    return this.promos.check(auth.userId, body);
  }
}

/** Admin Promos (APromos, APromoNew, APromo). */
@ApiTags('admin promos')
@Controller({ path: 'admin/promos', version: '1' })
export class AdminPromosController {
  constructor(private readonly promos: PromosService) {}

  @Get()
  @RequirePermission('promos.view')
  @ApiOperation({ summary: 'Every promo code, newest first' })
  @Returns(z.array(promoView))
  list(): Promise<z.infer<typeof promoView>[]> {
    return this.promos.list();
  }

  @Get(':code')
  @RequirePermission('promos.view')
  @ApiOperation({ summary: 'One promo code' })
  @Returns(promoView)
  one(@Param('code') code: string): Promise<z.infer<typeof promoView>> {
    return this.promos.one(code);
  }

  @Post()
  @RequirePermission('promos.change')
  @ApiOperation({ summary: 'Start a promo code' })
  @ApiBody({ schema: apiSchema(promoBody) })
  @ApiResponse({ status: 409, description: '`CODE_TAKEN`' })
  @ApiResponse({ status: 422, description: '`INVALID` with `field`' })
  @Returns(promoView)
  create(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(promoBody)) body: PromoBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof promoView>> {
    return this.promos.create(auth.staff, body, client);
  }

  @Post(':code/stop')
  @HttpCode(200)
  @RequirePermission('promos.change')
  @ApiOperation({ summary: 'Stop a live code early, with a reason' })
  @ApiBody({ schema: apiSchema(stopBody) })
  @ApiResponse({ status: 409, description: '`NOT_LIVE`' })
  @ApiResponse({ status: 422, description: '`REASON_NEEDED`' })
  @Returns(promoView)
  stop(
    @CurrentStaff() auth: StaffWithSession,
    @Param('code') code: string,
    @Body(new ZodPipe(stopBody)) body: z.infer<typeof stopBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof promoView>> {
    return this.promos.stop(auth.staff, code, body.reason, client);
  }
}
