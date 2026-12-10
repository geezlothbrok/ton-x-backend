import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { pricingBody, type PricingBody } from './pricing.schemas.js';
import { PricingService } from './pricing.service.js';
import { pricingView } from './pricing.views.js';

/** Admin Pricing (APricing, WAdmin; D-033). */
@ApiTags('admin pricing')
@Controller({ path: 'admin/pricing', version: '1' })
export class PricingController {
  constructor(private readonly pricing: PricingService) {}

  @Get()
  @RequirePermission('pricing.view')
  @ApiOperation({ summary: 'The rules for every trip and the price of each truck type' })
  @Returns(pricingView)
  view(): Promise<z.infer<typeof pricingView>> {
    return this.pricing.view();
  }

  @Put()
  @RequirePermission('pricing.change')
  @ApiOperation({
    summary: 'Save the prices',
    description:
      'Refused if someone saved since `basedOn`. A base fare or price per km changing by more than 25%, or any change to our fee, needs `confirmBig`. A type shown in the apps must keep a price.',
  })
  @ApiBody({ schema: apiSchema(pricingBody) })
  @ApiResponse({ status: 409, description: '`CHANGED_SINCE`, `BIG_CHANGE`' })
  @ApiResponse({ status: 422, description: '`INVALID`' })
  @Returns(pricingView)
  save(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(pricingBody)) body: PricingBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof pricingView>> {
    return this.pricing.save(auth.staff, body, client);
  }
}
