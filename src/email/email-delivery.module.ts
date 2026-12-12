import { Module } from '@nestjs/common';
import { ReceiptsModule } from '../receipts/receipts.module.js';
import { EmailDeliveryService } from './email-delivery.service.js';

/**
 * Sends the email outbox (D-100). Apart from EmailModule: receipts need the trip views,
 * which themselves use the outbox through EmailModule.
 */
@Module({
  imports: [ReceiptsModule],
  providers: [EmailDeliveryService],
  exports: [EmailDeliveryService],
})
export class EmailDeliveryModule {}
