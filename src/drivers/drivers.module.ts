import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DriverAccountController } from './driver-account.controller.js';
import { DriverAccountService } from './driver-account.service.js';

@Module({
  imports: [AuthModule],
  controllers: [DriverAccountController],
  providers: [DriverAccountService],
})
export class DriversModule {}
