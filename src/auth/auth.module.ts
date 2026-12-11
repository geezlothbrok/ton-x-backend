import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { AppAuthGuard } from './app-auth.guard.js';
import { AuthController } from './auth.controller.js';
import { GoogleIdTokenVerifier, GoogleKeySource, HttpGoogleKeySource } from './google-id-token.js';
import { PhoneAuthService } from './phone-auth.service.js';
import { TokensService } from './tokens.service.js';

@Module({
  controllers: [AuthController],
  providers: [
    PhoneAuthService,
    TokensService,
    AppAuthGuard,
    // Google's signing keys; the e2e tests swap in their own key set (no network).
    { provide: GoogleKeySource, useClass: HttpGoogleKeySource },
    {
      provide: GoogleIdTokenVerifier,
      inject: [ConfigService, GoogleKeySource],
      useFactory: (config: ConfigService<Env, true>, keys: GoogleKeySource) =>
        new GoogleIdTokenVerifier(config.get('GOOGLE_CLIENT_IDS', { infer: true }), keys),
    },
  ],
  exports: [TokensService, AppAuthGuard],
})
export class AuthModule {}
