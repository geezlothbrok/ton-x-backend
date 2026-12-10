import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { TeamController } from './team.controller.js';
import { TeamService } from './team.service.js';

@Module({
  imports: [AccessModule],
  controllers: [TeamController],
  providers: [TeamService],
})
export class TeamModule {}
