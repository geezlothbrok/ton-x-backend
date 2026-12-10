import { Module } from '@nestjs/common';
import { AdminAuthController } from './admin-auth.controller.js';
import { StaffAuthGuard } from './staff-auth.guard.js';
import { StaffAuthService } from './staff-auth.service.js';
import { StaffOnboardingService } from './staff-onboarding.service.js';

@Module({
  controllers: [AdminAuthController],
  providers: [StaffAuthService, StaffAuthGuard, StaffOnboardingService],
  exports: [StaffAuthService, StaffAuthGuard, StaffOnboardingService],
})
export class AdminAuthModule {}
