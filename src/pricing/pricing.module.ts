import { Global, Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { PricingController } from './pricing.controller.js';
import { PricingService } from './pricing.service.js';

/** Prices (D-033, D-049). Global: quotes and bookings read the saved prices. */
@Global()
@Module({
  imports: [AccessModule],
  controllers: [PricingController],
  providers: [PricingService],
  exports: [PricingService],
})
export class PricingModule {}
