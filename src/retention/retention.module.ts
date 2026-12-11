import { Module } from '@nestjs/common';
import { RetentionRunner } from './retention.runner.js';
import { RetentionService } from './retention.service.js';

/** Deleting what is not kept: finished complaints and old audit records (D-088). */
@Module({
  providers: [RetentionService, RetentionRunner],
  exports: [RetentionService],
})
export class RetentionModule {}
