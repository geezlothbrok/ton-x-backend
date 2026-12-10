import { Global, Module } from '@nestjs/common';
import { AccountDeletionService } from './account-deletion.service.js';

@Global()
@Module({ providers: [AccountDeletionService], exports: [AccountDeletionService] })
export class AccountsModule {}
