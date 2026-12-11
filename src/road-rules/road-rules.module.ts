import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AdminRoadRulesController, DriverRoadRulesController } from './road-rules.controller.js';
import { RoadRulesService } from './road-rules.service.js';

/** Road rules for drivers (D-026, D-037): the admin pages and the driver app. */
@Module({
  imports: [AccessModule, AuthModule],
  controllers: [AdminRoadRulesController, DriverRoadRulesController],
  providers: [RoadRulesService],
})
export class RoadRulesModule {}
