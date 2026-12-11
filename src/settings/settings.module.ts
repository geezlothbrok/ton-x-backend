import { Global, Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AdminSettingsController } from './settings.controller.js';
import { SettingsService } from './settings.service.js';

/** Global: dispatch, staff discounts and driver fees read the settings (D-037). */
@Global()
@Module({
  imports: [AccessModule],
  controllers: [AdminSettingsController],
  providers: [SettingsService],
  exports: [SettingsService],
})
export class SettingsModule {}
