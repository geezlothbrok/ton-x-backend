import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AdminTruckTypesController, TrucksController } from './trucks.controller.js';
import { TruckTypesService } from './truck-types.service.js';

@Module({
  imports: [AccessModule],
  controllers: [TrucksController, AdminTruckTypesController],
  providers: [TruckTypesService],
})
export class TrucksModule {}
