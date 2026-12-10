import { Module } from '@nestjs/common';
import { AdminAuthModule } from '../admin-auth/admin-auth.module.js';
import { PermissionGuard } from './permission.guard.js';

/** Import in any module whose controllers use @RequirePermission. */
@Module({
  imports: [AdminAuthModule],
  providers: [PermissionGuard],
  exports: [PermissionGuard, AdminAuthModule],
})
export class AccessModule {}
