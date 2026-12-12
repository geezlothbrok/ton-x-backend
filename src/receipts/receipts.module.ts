import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DispatchModule } from '../dispatch/dispatch.module.js';
import { ReceiptLinkController, ReceiptPdfController } from './receipts.controller.js';
import { ReceiptsService } from './receipts.service.js';

/** Receipt PDFs for customers (CReceipt "Download PDF", and the receipt email, D-100). */
@Module({
  imports: [AuthModule, DispatchModule],
  controllers: [ReceiptLinkController, ReceiptPdfController],
  providers: [ReceiptsService],
  exports: [ReceiptsService],
})
export class ReceiptsModule {}
