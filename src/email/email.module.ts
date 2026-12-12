import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { EmailOutbox } from './email-outbox.js';
import { EmailSender, LogEmailSender } from './email.js';
import { SmtpEmailSender } from './smtp.js';

export { EmailSender, LogEmailSender, type Email } from './email.js';
export { EmailOutbox } from './email-outbox.js';

/**
 * Email (D-100): the outbox staff onboarding and trips write to (global), and the mail
 * server it is sent through (EMAIL_PROVIDER: the log stand-in, or SMTP).
 */
@Global()
@Module({
  providers: [
    LogEmailSender,
    EmailOutbox,
    {
      provide: EmailSender,
      inject: [ConfigService, LogEmailSender],
      useFactory: (config: ConfigService<Env, true>, log: LogEmailSender) =>
        config.get('EMAIL_PROVIDER', { infer: true }) === 'smtp'
          ? new SmtpEmailSender(config, log)
          : log,
    },
  ],
  exports: [EmailSender, LogEmailSender, EmailOutbox],
})
export class EmailModule {}
