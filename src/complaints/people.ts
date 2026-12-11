import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../database/prisma.service.js';
import { formerName } from '../accounts/views.js';
import type { PartyRoleName } from './complaints.rules.js';

type Db = PrismaService | Prisma.TransactionClient;

/** The names a person has in each app, for complaint and review pages. */
export const PERSON = {
  select: {
    customer: { select: { fullName: true, businessName: true } },
    driver: { select: { fullName: true } },
    formerDriverName: true,
  },
} as const;

export interface PersonNames {
  customer: { fullName: string | null; businessName: string | null } | null;
  driver: { fullName: string | null } | null;
  /** Kept for staff when the driver account is deleted (D-081). */
  formerDriverName?: string | null;
}

/**
 * The person's name in the role they have here ("Kwame Mensah", or the business). A driver
 * who deleted their driver account shows the name kept for staff, "Kwame Mensah (former
 * driver)" (D-081).
 */
export function personName(u: PersonNames | null | undefined, role: PartyRoleName): string {
  if (role === 'driver') {
    return u && !u.driver ? formerName(u.formerDriverName) : (u?.driver?.fullName ?? 'Driver');
  }
  return u?.customer?.fullName ?? u?.customer?.businessName ?? 'Customer';
}

export const firstWord = (name: string) => name.trim().split(/\s+/)[0] || name;

/** Names of many people at once, by user id. */
export async function namesOf(db: Db, ids: string[]) {
  const rows = await db.user.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, ...PERSON.select },
  });
  return new Map<string, PersonNames>(rows.map((r) => [r.id, r]));
}

/** Staff blocks in force (ACustomer, ADriver), for "blocked" on complaint pages. */
export const activeAccountBlock = (role: PartyRoleName, now = new Date()) => ({
  scope: role,
  liftedAt: null,
  OR: [{ until: null }, { until: { gt: now } }],
});

/** The ids among `ids` that staff have blocked in this role now. */
export async function staffBlocked(db: Db, role: PartyRoleName, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await db.accountBlock.findMany({
    where: { userId: { in: ids }, ...activeAccountBlock(role) },
    select: { userId: true },
  });
  return new Set(rows.map((r) => r.userId));
}
