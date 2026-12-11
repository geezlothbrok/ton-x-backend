import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { LogSmsSender, SmsSender } from './sms.js';
import { TwilioSmsSender } from './twilio.js';

export { LogSmsSender, SmsSender } from './sms.js';

@Global()
@Module({
  providers: [
    LogSmsSender,
    {
      provide: SmsSender,
      inject: [ConfigService, LogSmsSender],
      useFactory: (config: ConfigService<Env, true>, log: LogSmsSender) =>
        config.get('SMS_PROVIDER', { infer: true }) === 'twilio'
          ? new TwilioSmsSender(config, log)
          : log,
    },
  ],
  exports: [SmsSender, LogSmsSender],
})
export class SmsModule {}
