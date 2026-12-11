import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { RoadRule, Staff } from '../generated/prisma/client.js';
import { roadRulePublished } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  iconOf,
  isNewFor,
  nextVersions,
  ruleChanges,
  ruleProblem,
  statusOf,
  tidy,
} from './road-rules.rules.js';
import type { driverRoadRule, roadRule, roadRuleRow, RuleBody } from './road-rules.views.js';

/** Approved drivers who still have an account (as ADrivers and staff messages count them). */
const DRIVERS = { approval: 'approved', user: { deletedAt: null } } as const;

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/**
 * Road rules (D-026, D-037). Staff publish the official text; every publish raises the
 * version. With "Drivers must confirm" on, every driver confirms that version again: the
 * rule is New in the driver app until they tap "I have read this", and each approved driver
 * gets a `road_rule` notification. Stand-in wording is never asked for.
 */
@Injectable()
export class RoadRulesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  // ——— Admin ———

  async list(now = new Date()): Promise<z.infer<typeof roadRuleRow>[]> {
    const [rules, drivers, reads] = await Promise.all([
      this.prisma.roadRule.findMany({ orderBy: { createdAt: 'desc' } }),
      this.prisma.driverProfile.count({ where: DRIVERS }),
      this.readCounts(),
    ]);
    return rules.map((r) => this.rowOf(r, reads.get(r.id) ?? 0, drivers, now));
  }

  async one(id: string, now = new Date()): Promise<z.infer<typeof roadRule>> {
    const r = await this.prisma.roadRule.findUnique({ where: { id } });
    if (!r) throw apiError(404, 'NOT_FOUND');
    const [drivers, reads] = await Promise.all([
      this.prisma.driverProfile.count({ where: DRIVERS }),
      this.readCounts(id),
    ]);
    return this.detailOf(r, reads.get(id) ?? 0, drivers, now);
  }

  /** POST (a new rule, `id` null) or PUT (publish an existing one). */
  async publish(
    staff: Staff,
    id: string | null,
    body: RuleBody,
    client: ClientInfo,
  ): Promise<z.infer<typeof roadRule>> {
    const text = tidy(body);
    const problem = ruleProblem(text);
    if (problem) throw apiError(422, problem.code, { field: problem.field });
    const now = new Date();
    const saved = await this.prisma.$transaction(
      async (tx) => {
        let before: RoadRule | null = null;
        if (id) {
          // One publish of a rule at a time, so versions never repeat.
          await tx.$queryRaw`SELECT id FROM road_rules WHERE id = ${id} FOR UPDATE`;
          before = await tx.roadRule.findUnique({ where: { id } });
          if (!before) throw apiError(404, 'NOT_FOUND');
        }
        const versions = nextVersions(before, body.mustConfirm, now);
        const fields = {
          ...text,
          inForceFrom: new Date(`${text.inForceFrom}T00:00:00Z`),
          mustConfirm: body.mustConfirm,
          draft: false,
          ...versions,
          updatedAt: now,
          updatedById: staff.id,
          updatedByName: staff.fullName,
        };
        const rule = before
          ? await tx.roadRule.update({ where: { id: before.id }, data: fields })
          : await tx.roadRule.create({ data: { id: randomUUID(), icon: 'road', ...fields } });
        const changes = ruleChanges(
          before && {
            ...before,
            inForceFrom: day(before.inForceFrom),
          },
          { ...text, mustConfirm: body.mustConfirm },
        );
        if (before && body.mustConfirm)
          changes.push({ field: 'confirm', label: 'Drivers confirm again', after: 'Yes' });
        await this.audit.write(
          {
            actor: staffActor(staff),
            action: before ? 'road_rule.published' : 'road_rule.added',
            category: 'administration',
            resource: { type: 'road-rule', id: rule.id, name: rule.title },
            outcome: 'success',
            source: 'admin_dashboard',
            changes,
            client,
          },
          tx,
        );
        if (body.mustConfirm) {
          const drivers = await tx.driverProfile.findMany({
            where: DRIVERS,
            select: { userId: true },
          });
          const draft = roadRulePublished({ title: rule.title, changed: before !== null });
          for (let i = 0; i < drivers.length; i += 1000)
            await this.notifications.notifyMany(
              tx,
              drivers.slice(i, i + 1000).map((d) => ({
                userId: d.userId,
                app: 'driver' as const,
                draft,
                dedupeKey: `road_rule:${rule.id}:${rule.version}`,
              })),
            );
        }
        return rule;
      },
      { timeout: 60_000 },
    );
    if (body.mustConfirm) this.notifications.kick();
    return this.one(saved.id, now);
  }

  // ——— Driver app ———

  async forDriver(userId: string): Promise<z.infer<typeof driverRoadRule>[]> {
    const [rules, reads] = await Promise.all([
      this.prisma.roadRule.findMany({ orderBy: { createdAt: 'desc' } }),
      this.prisma.roadRuleRead.findMany({
        where: { userId },
        select: { ruleId: true, version: true },
      }),
    ]);
    const read = new Map(reads.map((r) => [r.ruleId, r.version]));
    return rules.map((r) => ({
      id: r.id,
      title: r.title,
      icon: iconOf(r.icon),
      isNew: isNewFor(r, read.get(r.id) ?? null),
      summary: r.summary,
      appliesTo: r.appliesTo,
      inForceFrom: day(r.inForceFrom),
      penalty: r.penalty,
      whatToDo: r.whatToDo,
      sourceUrl: r.sourceUrl,
      draft: r.draft,
    }));
  }

  /** DRule "I have read this": records the version the driver read. */
  async markRead(userId: string, id: string): Promise<void> {
    const r = await this.prisma.roadRule.findUnique({ where: { id }, select: { version: true } });
    if (!r) throw apiError(404, 'NOT_FOUND');
    // Never lower: a slow request that saw an older version does not undo a newer read.
    await this.prisma.$executeRaw`
      INSERT INTO road_rule_reads (rule_id, user_id, version, read_at)
      VALUES (${id}, ${userId}::uuid, ${r.version}, now())
      ON CONFLICT (rule_id, user_id) DO UPDATE
      SET version = GREATEST(road_rule_reads.version, EXCLUDED.version), read_at = now()`;
  }

  // ——— Helpers ———

  /** Approved drivers who confirmed each rule's version to confirm. */
  private async readCounts(id?: string): Promise<Map<string, number>> {
    const rows = await this.prisma.$queryRaw<{ rule_id: string; n: bigint }[]>`
      SELECT x.rule_id, count(*) AS n
      FROM road_rule_reads x
      JOIN road_rules r ON r.id = x.rule_id
      JOIN driver_profiles d ON d.user_id = x.user_id
      JOIN users u ON u.id = x.user_id
      WHERE x.version >= r.confirm_version AND d.approval = 'approved' AND u.deleted_at IS NULL
        AND (${id ?? null}::text IS NULL OR x.rule_id = ${id ?? null}::text)
      GROUP BY x.rule_id`;
    return new Map(rows.map((r) => [r.rule_id, Number(r.n)]));
  }

  private rowOf(r: RoadRule, readBy: number, drivers: number, now: Date) {
    return {
      id: r.id,
      title: r.title,
      appliesTo: r.appliesTo,
      inForceFrom: day(r.inForceFrom),
      readBy,
      drivers,
      status: statusOf(r, readBy, drivers, now),
      draft: r.draft,
    };
  }

  private detailOf(r: RoadRule, readBy: number, drivers: number, now: Date) {
    return {
      ...this.rowOf(r, readBy, drivers, now),
      summary: r.summary,
      whatToDo: r.whatToDo,
      penalty: r.penalty,
      sourceUrl: r.sourceUrl,
      mustConfirm: r.mustConfirm,
      updatedAt: r.updatedAt.toISOString(),
      ...(r.updatedByName && { updatedBy: r.updatedByName }),
    };
  }
}
