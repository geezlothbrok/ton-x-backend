import { Global, Module } from '@nestjs/common';
import { EligibilityService } from './eligibility.service.js';

/** Journey eligibility (Spec §18, D-050): quotes, bookings and later dispatch use it. */
@Global()
@Module({ providers: [EligibilityService], exports: [EligibilityService] })
export class EligibilityModule {}
