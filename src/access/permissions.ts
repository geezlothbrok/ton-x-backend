/**
 * Staff permission names (D-028, D-031, D-035). This list must match the admin dashboard's
 * `apps/admin-dashboard/src/features/auth/permissions.ts`: the dashboard decides what to
 * show, the server decides what is allowed.
 */
export const PERMISSIONS = [
  'live.view',
  'bookings.view',
  'bookings.create',
  'bookings.assign',
  'bookings.adjust',
  'drivers.view',
  'drivers.block',
  'approvals.view',
  'approvals.decide',
  'trucks.view',
  'trucks.edit',
  'customers.view',
  'customers.change',
  'pricing.view',
  'pricing.change',
  'payments.view',
  'payments.change',
  'fees.view',
  'fees.change',
  'support.view',
  'support.change',
  'complaints.view',
  'complaints.handle',
  'complaints.evidence',
  'complaints.escalated',
  'complaints.moderate',
  'complaints.categories',
  'promos.view',
  'promos.change',
  'messages.view',
  'messages.send',
  'rules.view',
  'rules.change',
  'reports.view',
  'team.view',
  'team.manage',
  'audit.view',
  'audit.view_sensitive',
  'audit.view_security',
  'audit.export',
  'settings.view',
  'settings.change',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const KNOWN = new Set<string>(PERMISSIONS);
export const isPermission = (p: string): p is Permission => KNOWN.has(p);

export const ROLE_LABEL = {
  owner: 'Owner',
  dispatcher: 'Dispatcher',
  support: 'Support',
  finance: 'Finance',
} as const;
