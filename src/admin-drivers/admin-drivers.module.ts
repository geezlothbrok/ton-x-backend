import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { DispatchModule } from '../dispatch/dispatch.module.js';
import { AdminDriversController } from './admin-drivers.controller.js';
import { AdminDriversService } from './admin-drivers.service.js';

/** Admin Drivers (D-030): the list, one driver, blocking and unblocking. */
@Module({
  imports: [AccessModule, DispatchModule],
  controllers: [AdminDriversController],
  providers: [AdminDriversService],
})
export class AdminDriversModule {}
