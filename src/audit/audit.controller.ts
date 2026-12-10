import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermission } from '../access/permission.guard.js';
import { CurrentStaff } from '../admin-auth/staff-auth.guard.js';
import type { StaffWithSession } from '../admin-auth/staff-auth.service.js';
import { Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { AuditReadService } from './audit-read.service.js';
import {
  ACTOR_TYPES,
  AUDIT_CATEGORIES,
  AUDIT_OUTCOMES,
  HISTORY_SUBJECTS,
  auditEvent,
  auditHistory,
  auditList,
  teamChanges,
} from './audit.views.js';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

const filters = z
  .object({
    from: ymd.default(() => daysAgo(6)),
    to: ymd.default(() => daysAgo(0)),
    actor: z.enum(['all', ...ACTOR_TYPES]).default('all'),
    category: z.enum(['all', ...AUDIT_CATEGORIES]).default('all'),
    outcome: z.enum(['all', ...AUDIT_OUTCOMES]).default('all'),
    q: z.string().max(120).default(''),
  })
  .refine((f) => f.from <= f.to, { message: 'from is after to', path: ['from'] })
  // The log keeps 90 days (D-035); a year leaves room without unbounded scans.
  .refine((f) => Date.parse(f.to) - Date.parse(f.from) <= 366 * 86_400_000, {
    message: 'At most one year at a time',
    path: ['from'],
  });
const listQuery = filters.and(
  z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
);
const historyQuery = z.object({
  subject: z.enum(HISTORY_SUBJECTS),
  id: z.string().min(1).max(64),
});
const teamQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(8) });

const FILTER_DOCS = [
  ApiQuery({ name: 'from', required: false, description: 'YYYY-MM-DD (default 6 days ago)' }),
  ApiQuery({ name: 'to', required: false, description: 'YYYY-MM-DD (default today)' }),
  ApiQuery({ name: 'actor', required: false, enum: ['all', ...ACTOR_TYPES] }),
  ApiQuery({ name: 'category', required: false, enum: ['all', ...AUDIT_CATEGORIES] }),
  ApiQuery({ name: 'outcome', required: false, enum: ['all', ...AUDIT_OUTCOMES] }),
  ApiQuery({ name: 'q', required: false, description: 'Name, action, record or request id' }),
];
const filterDocs = (): MethodDecorator => (target, key, desc) => {
  for (const d of FILTER_DOCS) d(target, key, desc);
};

/**
 * The audit log for the dashboard (Spec §22, D-035). Read only: there is no route to write,
 * change or delete a record. Every route needs `audit.view`; security records need
 * `audit.view_security`, personal values `audit.view_sensitive`, and exports `audit.export`.
 */
@ApiTags('admin audit')
@Controller({ path: 'admin/audit', version: '1' })
export class AuditController {
  constructor(private readonly reader: AuditReadService) {}

  @Get()
  @RequirePermission('audit.view')
  @ApiOperation({ summary: 'Team "Recent changes": what staff changed, newest first' })
  @ApiQuery({ name: 'limit', required: false })
  @Returns(teamChanges)
  team(
    @Query(new ZodPipe(teamQuery)) q: z.infer<typeof teamQuery>,
  ): Promise<z.infer<typeof teamChanges>> {
    return this.reader.teamChanges(q.limit);
  }

  @Get('events')
  @RequirePermission('audit.view')
  @ApiOperation({ summary: 'Audit records, newest first, with filters' })
  @filterDocs()
  @ApiQuery({ name: 'limit', required: false })
  @Returns(auditList)
  list(
    @CurrentStaff() auth: StaffWithSession,
    @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof auditList>> {
    const { limit, ...f } = q;
    return this.reader.list(this.reader.viewer(auth.staff), f, limit, client);
  }

  // Before events/:id, so "events.csv" is not read as a record id.
  @Get('events.csv')
  @RequirePermission('audit.view', 'audit.export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="tonx-audit.csv"')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Export the filtered records as CSV (at most 10,000)' })
  @ApiProduces('text/csv')
  @filterDocs()
  @ApiResponse({ status: 200, description: 'CSV text', schema: { type: 'string' } })
  csv(
    @CurrentStaff() auth: StaffWithSession,
    @Query(new ZodPipe(filters)) f: z.infer<typeof filters>,
    @Client() client: ClientInfo,
  ): Promise<string> {
    return this.reader.csv(this.reader.viewer(auth.staff), f, client);
  }

  @Get('events/:id')
  @RequirePermission('audit.view')
  @ApiOperation({ summary: 'One record, with the tamper check and the same operation' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 403, description: '`SECURITY_HIDDEN` (needs audit.view_security)' })
  @Returns(auditEvent)
  event(
    @CurrentStaff() auth: StaffWithSession,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof auditEvent>> {
    return this.reader.event(this.reader.viewer(auth.staff), id, client);
  }

  @Get('history')
  @RequirePermission('audit.view')
  @ApiOperation({ summary: "A customer's, driver's, staff member's, trip's or truck's history" })
  @ApiQuery({ name: 'subject', enum: HISTORY_SUBJECTS })
  @ApiQuery({ name: 'id' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(auditHistory)
  history(
    @CurrentStaff() auth: StaffWithSession,
    @Query(new ZodPipe(historyQuery)) q: z.infer<typeof historyQuery>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof auditHistory>> {
    return this.reader.history(this.reader.viewer(auth.staff), q.subject, q.id, client);
  }
}
