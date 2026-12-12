import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { LogSmsSender, SmsSender } from './sms.js';
import { TwilioSmsSender } from './twilio.js';
import { UelloSendSmsSender } from './uellosend.js';
import { FallbackSmsSender } from './fallback.js';
import type { SmsSender as Sender } from './sms.js';

type Gateway = 'twilio' | 'uellosend';
const NAMES: Record<Gateway, string> = { twilio: 'Twilio', uellosend: 'UelloSend' };

function gateway(name: Gateway, config: ConfigService<Env, true>, log: LogSmsSender): Sender {
  return name === 'twilio' ? new TwilioSmsSender(config, log) : new UelloSendSmsSender(config, log);
}

export { LogSmsSender, SmsSender } from './sms.js';

@Global()
@Module({
  providers: [
    LogSmsSender,
    {
      provide: SmsSender,
      inject: [ConfigService, LogSmsSender],
      // D-097: the main gateway, and the second one when it fails (SMS_FALLBACK).
      useFactory: (config: ConfigService<Env, true>, log: LogSmsSender) => {
        const main = config.get('SMS_PROVIDER', { infer: true });
        if (main === 'log') return log;
        const spare = config.get('SMS_FALLBACK', { infer: true });
        const first = gateway(main, config, log);
        return spare === 'none'
          ? first
          : new FallbackSmsSender(first, gateway(spare, config, log), [NAMES[main], NAMES[spare]]);
      },
    },
  ],
  exports: [SmsSender, LogSmsSender],
})
export class SmsModule {}
