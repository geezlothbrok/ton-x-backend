import { Injectable } from '@nestjs/common';
import {
  hasAll,
  isPermission,
  ROLE_LABEL,
  ROLE_TEMPLATES,
  withViews,
  type Permission,
  type StaffRoleName,
} from '../access/permissions.js';
import { staffActor } from '../admin-auth/actor.js';
import { StaffOnboardingService } from '../admin-auth/staff-onboarding.service.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { Prisma, type Staff } from '../generated/prisma/client.js';

/** StaffMember in the dashboard (ATeam row and the person page). */
const memberOf = (s: Staff) => ({
  id: s.id,
  fullName: s.fullName,
  email: s.email,
  role: s.role,
  permissions: s.permissions.filter(isPermission),
  status: s.status,
  lastSeenAt: s.lastSeenAt?.toISOString() ?? null,
});

const ORDER = { active: 0, invited: 1, off: 2 } as const;

/**
 * Team (ATeam, D-031). Rules, as in the dashboard: nobody changes their own access; you can
 * only give permissions you have yourself; someone active must keep full access. Changes
 * take one at a time (a database lock), so two owners cannot remove each other at once.
 */
@Injectable()
export class TeamService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly onboarding: StaffOnboardingService,
  ) {}

  async list() {
    const staff = await this.prisma.staff.findMany({ orderBy: { fullName: 'asc' } });
    return staff.sort((a, b) => ORDER[a.status] - ORDER[b.status]).map(memberOf);
  }

  async member(id: string) {
    const s = await this.prisma.staff.findUnique({ where: { id } });
    if (!s) throw apiError(404, 'NOT_FOUND');
    return memberOf(s);
  }

  async invite(
    me: Staff,
    body: { fullName: string; email: string; role: StaffRoleName },
    client: ClientInfo,
  ) {
    const fullName = body.fullName.trim();
    const email = body.email.trim().toLowerCase();
    if (fullName.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw apiError(422, 'MISSING');
    }
    const permissions = ROLE_TEMPLATES[body.role];
    const beyond = permissions.find((p) => !me.permissions.includes(p));
    if (beyond) {
      await this.denied(me, beyond, 'invite someone with more access than their own', client);
      throw apiError(403, 'BEYOND_OWN');
    }
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const s = await tx.staff.create({
          data: { email, fullName, role: body.role, permissions, invitedById: me.id },
        });
        await this.audit.write(
          {
            actor: staffActor(me),
            action: 'staff.invited',
            category: 'administration',
            resource: { type: 'staff', id: s.id, name: fullName },
            outcome: 'success',
            source: 'admin_dashboard',
            changes: [
              { field: 'email', label: 'Work email', before: null, after: email, personal: true },
              { field: 'role', label: 'Starts as', before: null, after: ROLE_LABEL[body.role] },
            ],
            client,
            related: { staffId: s.id },
          },
          tx,
        );
        await this.onboarding.sendInvite(s, me, tx);
        return s;
      });
      this.onboarding.kickEmail();
      return memberOf(created);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw apiError(409, 'EMAIL_TAKEN');
      }
      throw err;
    }
  }

  async setAccess(
    me: Staff,
    id: string,
    body: { role: StaffRoleName; permissions: string[] },
    client: ClientInfo,
  ) {
    if (id === me.id) throw apiError(409, 'OWN_ACCESS');
    return this.prisma.$transaction(async (tx) => {
      await lockTeam(tx);
      const s = await tx.staff.findUnique({ where: { id } });
      if (!s) throw apiError(404, 'NOT_FOUND');
      const next = withViews(body.permissions);
      // Only what you have yourself can be given (permissions they already had may stay).
      const added = next.filter((p) => !s.permissions.includes(p));
      const beyond = added.find((p) => !me.permissions.includes(p));
      if (beyond) {
        await this.denied(me, beyond, `give ${s.fullName} access they do not have`, client, tx);
        throw apiError(403, 'BEYOND_OWN');
      }
      if (hasAll(s.permissions) && !hasAll(next) && !(await otherFullAccess(tx, s.id))) {
        throw apiError(409, 'LAST_FULL_ACCESS');
      }
      const removed = s.permissions.filter((p) => isPermission(p) && !next.includes(p));
      const updated = await tx.staff.update({
        where: { id },
        data: { role: body.role, permissions: next },
      });
      await this.audit.write(
        {
          actor: staffActor(me),
          action: 'staff.access_changed',
          category: 'administration',
          resource: { type: 'staff', id, name: s.fullName },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [
            ...(s.role !== body.role
              ? [
                  {
                    field: 'role',
                    label: 'Started from',
                    before: ROLE_LABEL[s.role],
                    after: ROLE_LABEL[body.role],
                  },
                ]
              : []),
            ...added.map((p) => ({ field: p, label: p, before: 'No', after: 'Yes' })),
            ...removed.map((p) => ({ field: p, label: p, before: 'Yes', after: 'No' })),
          ],
          client,
          related: { staffId: id },
        },
        tx,
      );
      return memberOf(updated);
    });
  }

  /** Turns an account off or back on. "Off" on an invite cancels it (the link stops working). */
  async setOff(me: Staff, id: string, off: boolean, client: ClientInfo) {
    if (id === me.id) throw apiError(409, 'OWN_ACCESS');
    return this.prisma.$transaction(async (tx) => {
      await lockTeam(tx);
      const s = await tx.staff.findUnique({ where: { id } });
      if (!s) throw apiError(404, 'NOT_FOUND');
      const record = (
        action: string,
        changes = [] as { field: string; label: string; before: string; after: string }[],
      ) =>
        this.audit.write(
          {
            actor: staffActor(me),
            action,
            category: 'administration',
            resource: { type: 'staff', id, name: s.fullName },
            outcome: 'success',
            source: 'admin_dashboard',
            changes,
            client,
            related: { staffId: id },
          },
          tx,
        );

      if (s.status === 'invited') {
        if (!off) throw apiError(409, 'INVITE_PENDING');
        await tx.staff.delete({ where: { id } });
        await record('staff.invite_cancelled');
        return { ...memberOf(s), status: 'off' as const };
      }
      if (
        off &&
        s.status === 'active' &&
        hasAll(s.permissions) &&
        !(await otherFullAccess(tx, id))
      ) {
        throw apiError(409, 'LAST_FULL_ACCESS');
      }
      if ((s.status === 'off') === off) return memberOf(s);
      const updated = await tx.staff.update({
        where: { id },
        data: { status: off ? 'off' : 'active' },
      });
      if (off) {
        await tx.session.updateMany({
          where: { staffId: id, revokedAt: null },
          data: { revokedAt: new Date(), revokeReason: 'staff_off' },
        });
      }
      await record(off ? 'staff.turned_off' : 'staff.turned_on', [
        {
          field: 'status',
          label: 'Account',
          before: off ? 'Active' : 'Turned off',
          after: off ? 'Turned off' : 'Active',
        },
      ]);
      return memberOf(updated);
    });
  }

  private denied(
    me: Staff,
    permission: Permission,
    what: string,
    client: ClientInfo,
    db?: Prisma.TransactionClient,
  ) {
    return this.audit.write(
      {
        actor: staffActor(me),
        action: 'access.denied',
        category: 'security',
        resource: { type: 'staff', id: me.id, name: me.fullName },
        outcome: 'denied',
        reason: `Tried to ${what} (${permission})`,
        security: true,
        source: 'admin_dashboard',
        client,
        related: { staffId: me.id },
      },
      db,
    );
  }
}

const lockTeam = (tx: Prisma.TransactionClient) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonx.team'))`;

/** Whether an active person other than `exceptId` still has every permission. */
async function otherFullAccess(tx: Prisma.TransactionClient, exceptId: string) {
  const others = await tx.staff.findMany({
    where: { id: { not: exceptId }, status: 'active' },
    select: { permissions: true },
  });
  return others.some((o) => hasAll(o.permissions));
}
