import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DriverPapersService } from './driver-papers.service.js';
import { RegistrationController } from './registration.controller.js';
import { RegistrationService } from './registration.service.js';

@Module({
  imports: [AuthModule],
  controllers: [RegistrationController],
  providers: [RegistrationService, DriverPapersService],
})
export class RegistrationModule {}
