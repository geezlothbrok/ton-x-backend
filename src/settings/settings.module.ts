import { Global, Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AdminSettingsController, AppConfigController } from './settings.controller.js';
import { SettingsService } from './settings.service.js';

/**
 * Global: dispatch, staff discounts, money changes, driver fees and the admin targets read the
 * settings (D-037). The apps read the support phone from the public app config.
 */
@Global()
@Module({
  imports: [AccessModule],
  controllers: [AdminSettingsController, AppConfigController],
  providers: [SettingsService],
  exports: [SettingsService],
})
export class SettingsModule {}
