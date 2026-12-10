import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { apiSchema } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import {
  truckTypeBody,
  truckTypePatch,
  type TruckTypeBody,
  type TruckTypePatch,
} from './truck-types.schemas.js';
import { TruckTypesService } from './truck-types.service.js';
import { Returns } from '../common/api-schema.js';
import {
  adminTruckType,
  adminTruckTypes,
  appTruckTypes,
  truckCatalog,
} from './truck-types.views.js';

const idParam = new ZodPipe(z.uuid());

/** The truck types the apps offer (DVehicleType, and booking later). */
@ApiTags('trucks')
@Controller({ path: 'trucks', version: '1' })
export class TrucksController {
  constructor(private readonly types: TruckTypesService) {}

  @Get('types')
  @ApiOperation({ summary: 'Truck types shown in the apps, in order (no sign-in needed)' })
  @Returns(appTruckTypes)
  catalogue(): Promise<z.infer<typeof appTruckTypes>> {
    return this.types.forApps();
  }

  @Get('catalog')
  @ApiOperation({
    summary: 'Truck types customers can book, with their prices (no sign-in needed)',
    description: 'Only types shown in the apps that have a price. Fares come from POST /quotes.',
  })
  @Returns(truckCatalog)
  catalog(): Promise<z.infer<typeof truckCatalog>> {
    return this.types.catalog();
  }
}

/** Admin truck types (ATrucks, ATruckType). */
@ApiTags('admin trucks')
@Controller({ path: 'admin/truck-types', version: '1' })
export class AdminTruckTypesController {
  constructor(private readonly types: TruckTypesService) {}

  @Get()
  @RequirePermission('trucks.view')
  @ApiOperation({ summary: 'Every truck type, hidden ones too' })
  @Returns(adminTruckTypes)
  list(): Promise<z.infer<typeof adminTruckTypes>> {
    return this.types.list();
  }

  @Get(':id')
  @RequirePermission('trucks.view')
  @ApiOperation({ summary: 'One truck type' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(adminTruckType)
  get(@Param('id', idParam) id: string): Promise<z.infer<typeof adminTruckType>> {
    return this.types.get(id);
  }

  @Post()
  @RequirePermission('trucks.edit')
  @ApiOperation({ summary: 'Add a truck type (starts hidden from the apps)' })
  @ApiBody({ schema: apiSchema(truckTypeBody) })
  @ApiResponse({ status: 409, description: '`NAME_TAKEN`' })
  @Returns(adminTruckType, 201)
  create(
    @CurrentStaff() auth: StaffWithSession,
    @Body(new ZodPipe(truckTypeBody)) body: TruckTypeBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adminTruckType>> {
    return this.types.create(auth.staff, body, client);
  }

  @Patch(':id')
  @RequirePermission('trucks.edit')
  @ApiOperation({ summary: 'Change a truck type, or hide or show it in the apps' })
  @ApiBody({ schema: apiSchema(truckTypePatch) })
  @ApiResponse({
    status: 409,
    description: '`NAME_TAKEN`, or `NO_PRICE`: set its prices on Pricing first',
  })
  @Returns(adminTruckType)
  update(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id', idParam) id: string,
    @Body(new ZodPipe(truckTypePatch)) patch: TruckTypePatch,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof adminTruckType>> {
    return this.types.update(auth.staff, id, patch, client);
  }
}
