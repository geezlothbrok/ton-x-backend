import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { QuotesModule } from '../quotes/quotes.module.js';
import { AdminPromosController, CustomerPromosController } from './promos.controller.js';
import { PromosService } from './promos.service.js';

/** Promo codes (D-050). Bookings use `redeem` inside their transaction. */
@Module({
  imports: [AccessModule, AuthModule, QuotesModule],
  controllers: [CustomerPromosController, AdminPromosController],
  providers: [PromosService],
  exports: [PromosService],
})
export class PromosModule {}
