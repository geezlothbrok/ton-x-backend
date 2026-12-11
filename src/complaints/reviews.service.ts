import { Injectable } from '@nestjs/common';
import { customerActor, driverActor } from '../accounts/views.js';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, Staff } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { HELD_REASON } from '../trips/loading.js';
import type { Owner } from './complaint-photos.service.js';
import {
  HIDE_REASONS,
  reportReasonLabel,
  reviewDecisionAllowed,
  reviewName,
  toCheck,
  type ModeratedState,
  type PartyRoleName,
} from './complaints.rules.js';
import type { ReviewBody, reviewDetail, reviewRow } from './complaints.schemas.js';
import { namesOf, personName } from './people.js';
import type { z } from 'zod';

type Row = z.infer<typeof reviewRow>;
type Detail = z.infer<typeof reviewDetail>;

/** Reports per person per hour. */
const REPORTS_PER_HOUR = 20;
/** "All reviews" shows the newest ones. */
const ALL_LIMIT = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const INCLUDE = {
  booking: { select: { number: true } },
  reports: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.RatingInclude;
type Rating = Prisma.RatingGetPayload<{ include: typeof INCLUDE }>;

/** Written reviews only (a rating without text has nothing to moderate). */
const WRITTEN: Prisma.RatingWhereInput = { review: { not: 'none' }, comment: { not: '' } };

const STATE_WORD: Record<ModeratedState, string> = {
  published: 'Shown',
  held: 'Held',
  hidden: 'Hidden',
};

/**
 * Review moderation (Spec §19 B, D-018, D-060). Reviews are never removed silently: held
 * reviews wait for a moderator, people can report a review, and showing, keeping or hiding
 * one is a recorded decision with a reason. A review's id is its rating's id.
 */
@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
  ) {}

  private rolesOf(r: { direction: string }): { by: PartyRoleName; about: PartyRoleName } {
    return r.direction === 'customer_to_driver'
      ? { by: 'customer', about: 'driver' }
      : { by: 'driver', about: 'customer' };
  }

  private async rows(list: Rating[]): Promise<Row[]> {
    const names = await namesOf(
      this.prisma,
      list.flatMap((r) => [r.reviewerId, r.revieweeId]),
    );
    return list.map((r) => {
      const roles = this.rolesOf(r);
      const state = r.review as ModeratedState;
      return {
        id: r.id,
        stars: r.stars,
        text: r.comment,
        by: {
          id: r.reviewerId,
          name: personName(names.get(r.reviewerId), roles.by),
          role: roles.by,
        },
        about: {
          id: r.revieweeId,
          name: personName(names.get(r.revieweeId), roles.about),
          role: roles.about,
        },
        tripId: tripNumber(r.booking.number),
        createdAt: r.createdAt.toISOString(),
        state,
        ...(state === 'held' && { heldFor: 'personal_details' as const }),
        reports: r.reports.map((x) => ({
          reason: reportReasonLabel(x.reason),
          byRole: x.reporterRole,
          at: x.createdAt.toISOString(),
        })),
        openReports: r.reports.filter((x) => x.open).length,
      };
    });
  }

  /** ACompReviews: to check (held, or reported since the last decision), hidden, or all. */
  async list(filter: 'to_check' | 'hidden' | 'all') {
    if (filter === 'all') {
      const newest = await this.prisma.rating.findMany({
        where: WRITTEN,
        include: INCLUDE,
        orderBy: { createdAt: 'desc' },
        take: ALL_LIMIT,
      });
      return this.rows(newest.reverse());
    }
    const where: Prisma.RatingWhereInput =
      filter === 'hidden'
        ? { ...WRITTEN, review: 'hidden' }
        : {
            ...WRITTEN,
            OR: [{ review: 'held' }, { review: 'published', reports: { some: { open: true } } }],
          };
    const list = await this.prisma.rating.findMany({
      where,
      include: INCLUDE,
      orderBy: { createdAt: 'asc' },
      take: ALL_LIMIT,
    });
    const rows = await this.rows(list);
    return filter === 'to_check' ? rows.filter((r) => toCheck(r.state, r.openReports)) : rows;
  }

  async one(id: string): Promise<Detail> {
    if (!UUID.test(id)) throw apiError(404, 'NOT_FOUND');
    const r = await this.prisma.rating.findFirst({
      where: { id, ...WRITTEN },
      include: {
        ...INCLUDE,
        decisions: {
          orderBy: [{ at: 'asc' }, { id: 'asc' }],
          include: { staff: { select: { fullName: true } } },
        },
      },
    });
    if (!r) throw apiError(404, 'NOT_FOUND');
    const [row] = await this.rows([r]);
    const history = r.decisions.map((d) => ({
      action: d.action,
      at: d.at.toISOString(),
      ...(d.staff && { by: d.staff.fullName }),
      ...(d.reason && { reason: d.reason }),
    }));
    // Reviews held before moderation history was kept still show why they wait.
    if (r.review === 'held' && !history.some((h) => h.action === 'held'))
      history.unshift({ action: 'held', at: r.createdAt.toISOString(), reason: HELD_REASON });
    return { ...row, history };
  }

  /** Show, keep or hide, with the rules of the dashboard (D-018). */
  async decide(staff: Staff, id: string, body: ReviewBody, client: ClientInfo) {
    if (!UUID.test(id)) throw apiError(404, 'NOT_FOUND');
    await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM ratings WHERE id = ${id}::uuid FOR UPDATE`;
      const r = locked.length
        ? await tx.rating.findFirst({ where: { id, ...WRITTEN }, include: INCLUDE })
        : null;
      if (!r) throw apiError(404, 'NOT_FOUND');
      const state = r.review as ModeratedState;
      const open = r.reports.filter((x) => x.open).length;
      const note = body.note?.trim();
      if (!reviewDecisionAllowed(body.decision, state, open))
        throw apiError(409, 'ALREADY_DECIDED', { state });
      if (body.decision === 'hide' && !body.reason) throw apiError(422, 'REASON_NEEDED');
      if (body.decision === 'hide' && body.reason === 'other' && !note)
        throw apiError(422, 'NOTE_NEEDED');
      if (body.decision === 'show' && state === 'hidden' && !note)
        throw apiError(422, 'NOTE_NEEDED');
      const reason =
        body.decision === 'hide'
          ? [HIDE_REASONS[body.reason!], note].filter(Boolean).join(': ')
          : note || undefined;
      const after: ModeratedState = body.decision === 'hide' ? 'hidden' : 'published';
      const action =
        body.decision === 'hide' ? 'hidden' : body.decision === 'keep' ? 'kept' : 'shown';
      await tx.rating.update({ where: { id }, data: { review: after } });
      // Reports up to now are answered by this decision.
      await tx.reviewReport.updateMany({
        where: { ratingId: id, open: true },
        data: { open: null },
      });
      await tx.reviewDecision.create({
        data: { ratingId: id, action, staffId: staff.id, reason: reason ?? null },
      });
      const [row] = await this.rows([r]);
      const customer = [row.by, row.about].find((p) => p.role === 'customer');
      const driver = [row.by, row.about].find((p) => p.role === 'driver');
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: `review.${action}`,
          category: 'complaint',
          resource: {
            type: 'review',
            id,
            name: reviewName(row.by.name, r.stars, row.about.name),
          },
          outcome: 'success',
          source: 'admin_dashboard',
          reason,
          changes: [
            {
              field: 'review',
              label: 'Review',
              before: STATE_WORD[state],
              after: STATE_WORD[after],
            },
          ],
          client,
          related: { bookingId: r.bookingId, customerId: customer?.id, driverId: driver?.id },
        },
        tx,
      );
    });
    return this.one(id);
  }

  /**
   * "Report this review" in the apps. The review stays up until a moderator decides; one
   * open report per person per review, and never your own review.
   */
  async report(owner: Owner, id: string, reasonRaw: string, client: ClientInfo) {
    if (!UUID.test(id)) throw apiError(404, 'NOT_FOUND');
    const r = await this.prisma.rating.findFirst({
      where: { id, review: 'published', comment: { not: '' } },
    });
    if (!r) throw apiError(404, 'NOT_FOUND');
    if (r.reviewerId === owner.userId) throw apiError(422, 'OWN_REVIEW');
    const hit = await this.limits.hit(`review-report:${owner.userId}`, REPORTS_PER_HOUR, 3600);
    if (!hit.allowed)
      throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfterSec: hit.retryAfterSec });
    const reason = reasonRaw.trim();
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.reviewReport.create({
          data: { ratingId: id, reporterId: owner.userId, reporterRole: owner.app, reason },
        });
        await tx.reviewDecision.create({
          data: { ratingId: id, action: 'reported', reason: reportReasonLabel(reason) },
        });
        const names = await namesOf(tx, [owner.userId, r.reviewerId, r.revieweeId]);
        const roles = this.rolesOf(r);
        const me = personName(names.get(owner.userId), owner.app);
        await this.audit.write(
          {
            actor:
              owner.app === 'customer'
                ? customerActor(owner.userId, me)
                : driverActor(owner.userId, me),
            action: 'review.reported',
            category: 'complaint',
            resource: {
              type: 'review',
              id,
              name: reviewName(
                personName(names.get(r.reviewerId), roles.by),
                r.stars,
                personName(names.get(r.revieweeId), roles.about),
              ),
            },
            outcome: 'success',
            source: owner.app === 'customer' ? 'customer_app' : 'driver_app',
            reason: reportReasonLabel(reason),
            client,
            related: {
              bookingId: r.bookingId,
              customerId: roles.by === 'customer' ? r.reviewerId : r.revieweeId,
              driverId: roles.by === 'driver' ? r.reviewerId : r.revieweeId,
            },
          },
          tx,
        );
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw apiError(409, 'ALREADY_REPORTED');
      throw e;
    }
    return { ok: true as const };
  }
}
