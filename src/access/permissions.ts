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
  'campaigns.view',
  'campaigns.change',
  'campaigns.occasions',
  'campaigns.launch',
  'campaigns.approve',
  'campaigns.export',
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

export type StaffRoleName = keyof typeof ROLE_LABEL;

const areaOf = (p: Permission) => p.slice(0, p.indexOf('.'));
const viewOf = (area: string) => `${area}.view` as Permission;

/** Adds the "see" permission for every area where someone may act, in the list's order. */
export function withViews(list: readonly string[]): Permission[] {
  const set = new Set<string>(list.filter(isPermission));
  for (const p of [...set]) set.add(viewOf(areaOf(p as Permission)));
  return PERMISSIONS.filter((p) => set.has(p));
}

export const hasAll = (list: readonly string[]) => PERMISSIONS.every((p) => list.includes(p));

const full = (...areas: string[]) => PERMISSIONS.filter((p) => areas.includes(areaOf(p)));
const look = (...areas: string[]) => areas.map(viewOf);

/**
 * Starting permissions for each role (ATeam "What each role can do", D-028). Same as
 * ROLE_TEMPLATES in the admin dashboard; owners start with everything.
 */
export const ROLE_TEMPLATES: Record<StaffRoleName, Permission[]> = {
  owner: [...PERMISSIONS],
  dispatcher: withViews([
    ...full('live', 'bookings'),
    ...look('drivers', 'trucks', 'customers', 'support'),
  ]),
  support: withViews([
    ...full('drivers', 'approvals', 'customers', 'support', 'messages', 'rules'),
    // Campaigns (D-062): owners run them; others see them to answer customers' questions.
    'campaigns.view',
    'complaints.handle',
    'complaints.evidence',
    'complaints.moderate',
    ...look('live', 'bookings', 'trucks'),
  ]),
  finance: withViews([
    ...full('trucks', 'pricing', 'payments', 'fees', 'promos'),
    'campaigns.view',
    ...look('live', 'bookings', 'drivers', 'customers'),
    'reports.view',
  ]),
};
