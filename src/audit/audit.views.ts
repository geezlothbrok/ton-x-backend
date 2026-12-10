import { z } from 'zod';

export const ACTOR_TYPES = ['customer', 'driver', 'admin', 'system'] as const;
export const AUDIT_CATEGORIES = [
  'authentication',
  'account',
  'booking',
  'trip',
  'payment',
  'vehicle',
  'complaint',
  'support',
  'administration',
  'security',
  'system',
] as const;
export const AUDIT_OUTCOMES = ['success', 'failure', 'denied', 'partial'] as const;
export const AUDIT_SOURCES = [
  'customer-app',
  'driver-app',
  'admin-dashboard',
  'api',
  'background-job',
  'integration',
] as const;
export const HISTORY_SUBJECTS = ['customer', 'driver', 'booking', 'staff', 'vehicle'] as const;

/** One row of the audit table (AuditLogs, D-035). */
export const auditRow = z.object({
  id: z.uuid(),
  occurredAt: z.iso.datetime(),
  actor: z.object({
    /** "unknown" when the person could not be identified (a failed log-in). */
    id: z.string(),
    type: z.enum(ACTOR_TYPES),
    role: z.string(),
    name: z.string(),
  }),
  action: z.string(),
  category: z.enum(AUDIT_CATEGORIES),
  summary: z.string(),
  outcome: z.enum(AUDIT_OUTCOMES),
  security: z.boolean(),
});

export const auditList = z.object({
  rows: z.array(auditRow),
  total: z.number().int(),
  /** Security records left out because the viewer lacks audit.view_security. */
  securityHidden: z.number().int(),
});

const change = z.object({
  label: z.string(),
  before: z.string().nullable(),
  after: z.string().nullable(),
  personal: z.boolean().optional(),
  /** The viewer may not see personal values (no audit.view_sensitive). */
  hidden: z.boolean().optional(),
});

/** One record (AuditRecord). */
export const auditEvent = auditRow.extend({
  resource: z.object({ type: z.string(), id: z.string(), name: z.string().optional() }),
  reason: z.string().optional(),
  changes: z.array(change),
  source: z.enum(AUDIT_SOURCES),
  requestId: z.string(),
  correlationId: z.string(),
  related: z.object({
    bookingId: z.string().optional(),
    tripId: z.string().optional(),
    customerId: z.string().optional(),
    driverId: z.string().optional(),
    vehicleId: z.string().optional(),
    staffId: z.string().optional(),
  }),
  names: z.object({
    customer: z.string().optional(),
    driver: z.string().optional(),
    staff: z.string().optional(),
  }),
  network: z.object({ ip: z.string(), device: z.string() }).optional(),
  networkHidden: z.boolean().optional(),
  hash: z.string(),
  prevHash: z.string(),
  /** The server re-checked this record and its neighbours against their hashes. */
  chainOk: z.boolean(),
  /** Other records of the same operation (same correlation id), oldest first. */
  linked: z.array(auditRow),
});

export const auditHistory = z.object({
  subject: z.enum(HISTORY_SUBJECTS),
  id: z.string(),
  name: z.string(),
  rows: z.array(auditRow),
  securityHidden: z.number().int(),
});

/** Team "Recent changes": staff changes in plain words. */
export const teamChanges = z.object({
  rows: z.array(
    z.object({ id: z.uuid(), who: z.string(), what: z.string(), at: z.iso.datetime() }),
  ),
  total: z.number().int(),
});
