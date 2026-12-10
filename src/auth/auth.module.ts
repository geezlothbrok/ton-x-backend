import { Module } from '@nestjs/common';
import { AppAuthGuard } from './app-auth.guard.js';
import { AuthController } from './auth.controller.js';
import { PhoneAuthService } from './phone-auth.service.js';
import { TokensService } from './tokens.service.js';

@Module({
  controllers: [AuthController],
  providers: [PhoneAuthService, TokensService, AppAuthGuard],
  exports: [TokensService, AppAuthGuard],
})
export class AuthModule {}
