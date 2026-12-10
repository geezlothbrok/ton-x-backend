import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiCookieAuth, ApiForbiddenResponse, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { staffActor } from '../admin-auth/actor.js';
import { STAFF_COOKIE, StaffAuthGuard } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import { clientInfoOf } from '../common/client-info.js';
import type { Permission } from './permissions.js';

const PERMS_KEY = 'tonx:permissions';

/**
 * Checks the signed-in staff member's own permission list (D-031) on every request. Runs
 * after StaffAuthGuard, which loads the person fresh from the database, so a change of
 * access takes effect on the next request. Refusals become security records (D-035).
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const needed = this.reflector.getAllAndOverride<Permission[]>(PERMS_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    const req = ctx.switchToHttp().getRequest<Request & { staffAuth?: StaffWithSession }>();
    const staff = req.staffAuth?.staff;
    if (!staff) throw apiError(401, 'NOT_SIGNED_IN');
    const missing = needed.find((p) => !staff.permissions.includes(p));
    if (!missing) return true;
    await this.audit.write({
      actor: staffActor(staff),
      action: 'access.denied',
      category: 'security',
      resource: { type: 'route', id: `${req.method} ${req.path}` },
      outcome: 'denied',
      reason: `Needs ${missing}`,
      security: true,
      source: 'admin_dashboard',
      client: clientInfoOf(req),
      related: { staffId: staff.id },
    });
    throw apiError(403, 'NOT_ALLOWED');
  }
}

/** `@RequirePermission('team.manage')`: signed-in staff who have every listed permission. */
export const RequirePermission = (...permissions: Permission[]) =>
  applyDecorators(
    SetMetadata(PERMS_KEY, permissions),
    UseGuards(StaffAuthGuard, PermissionGuard),
    ApiCookieAuth(STAFF_COOKIE),
    ApiUnauthorizedResponse({ description: '`NOT_SIGNED_IN`' }),
    ApiForbiddenResponse({ description: `\`NOT_ALLOWED\` (needs ${permissions.join(', ')})` }),
  );
