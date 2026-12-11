import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { z } from 'zod';
import { staffDriverName } from '../accounts/views.js';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, Staff } from '../generated/prisma/client.js';
import { feeNotFound, feeReceived, feeReminder } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { toCedis } from '../pricing/money.js';
import { FeesLedger } from './fees-ledger.service.js';
import {
  addDays,
  autoReminderFor,
  feeNumberOf,
  feeReference,
  feeStatusOf,
  mondayOf,
  ymd,
  type FeeStatus,
} from './ledger.rules.js';
import type { feeListView, FeesQuery, feeView } from './money.schemas.js';

type Fee = z.infer<typeof feeView>;

const include = {
  driver: { select: { formerDriverName: true, driver: { select: { fullName: true } } } },
  receivedBy: { select: { fullName: true } },
} satisfies Prisma.DriverFeeStatementInclude;

type Row = Prisma.DriverFeeStatementGetPayload<{ include: typeof include }>;

const STATUS_WORDS: Record<FeeStatus, string> = {
  to_check: 'To check',
  owing: 'Owing',
  late: 'Late, locked',
  received: 'Received',
};

// To check first, then what is still owed (newest due first), received last.
const RANK: Record<FeeStatus, number> = { to_check: 0, owing: 1, late: 1, received: 2 };

const CLEAR_NOT_FOUND = { notFoundAt: null, notFoundMomoId: null, notFoundReason: null };

/** Received statements stay on the page this long. */
const RECEIVED_SHOWN_DAYS = 90;

/** "Former driver" once they deleted the driver account (D-055 item 11). */
const nameOf = (r: Row) => staffDriverName(r.driver);

function feeOf(r: Row, now: Date): Fee {
  return {
    id: feeReference(r.number),
    driverId: r.driverId,
    driver: nameOf(r),
    amount: toCedis(r.amountP),
    ...(r.reportedMomoId
      ? { paidBy: { kind: 'momo' as const, momoId: r.reportedMomoId } }
      : r.receivedAt
        ? { paidBy: { kind: 'cash' as const } }
        : {}),
    dueOn: ymd(r.dueOn),
    status: feeStatusOf(r, now),
    ...(r.remindedAt && { remindedAt: r.remindedAt.toISOString() }),
    ...(r.receivedAt && {
      received: { at: r.receivedAt.toISOString(), by: r.receivedBy?.fullName ?? 'Removed staff' },
    }),
    ...(r.notFoundAt &&
      !r.receivedAt && {
        notFound: {
          momoId: r.notFoundMomoId!,
          reason: r.notFoundReason!,
          at: r.notFoundAt.toISOString(),
        },
      }),
  };
}

/** Automatic reminders in the audit log. */
const REMINDERS = {
  type: 'system' as const,
  id: null,
  role: 'Fees',
  name: 'Automatic fee reminders',
};

/** Late fees older than this get no more automatic reminders (staff follow them up). */
const AUTO_REMIND_MAX_DAYS = 60;

const remindedToday = (r: { remindedAt: Date | null }, now: Date) =>
  !!r.remindedAt && ymd(r.remindedAt) === ymd(now);

/**
 * Driver fees (AFees; D-055): each driver's weekly statements, payments to check, and late
 * fees that keep drivers offline. Reminders and "received" tell the driver (D-056).
 */
@Injectable()
export class AdminFeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: FeesLedger,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly modules: ModuleRef,
  ) {}

  /** The driver's reminder; one per statement per day. */
  private remindDriver(tx: Prisma.TransactionClient, r: Row, late: boolean, now: Date) {
    return this.notifications.notify(tx, {
      userId: r.driverId,
      app: 'driver',
      draft: feeReminder({
        amount: toCedis(r.amountP),
        reference: feeReference(r.number),
        dueOn: r.dueOn,
        late,
      }),
      dedupeKey: `fee_reminder:${r.id}:${ymd(now)}`,
    });
  }

  async list(q: FeesQuery, now = new Date()): Promise<z.infer<typeof feeListView>> {
    await this.ledger.syncAll(now);
    const rows = await this.prisma.driverFeeStatement.findMany({
      where: {
        amountP: { gt: 0 },
        OR: [{ receivedAt: null }, { receivedAt: { gte: addDays(now, -RECEIVED_SHOWN_DAYS) } }],
      },
      include,
    });
    const all = rows.map((r) => feeOf(r, now));
    const text = q.q.toLowerCase();
    const shown = all
      .filter((f) => q.status === 'all' || f.status === q.status)
      .filter(
        (f) => !text || f.driver.toLowerCase().includes(text) || f.id.toLowerCase().includes(text),
      )
      .sort(
        (a, b) =>
          RANK[a.status] - RANK[b.status] ||
          b.dueOn.localeCompare(a.dueOn) ||
          a.driver.localeCompare(b.driver),
      );
    const today = ymd(now);
    const open = all.filter((f) => f.status !== 'received');
    const late = all.filter(
      (f) => f.status === 'late' || (f.status === 'to_check' && f.dueOn < today),
    );
    const monday = mondayOf(now).toISOString();
    const sum = (fs: Fee[]) => Math.round(fs.reduce((n, f) => n + f.amount * 100, 0)) / 100;
    return {
      rows: shown.slice(0, q.limit),
      total: shown.length,
      summary: {
        owed: sum(open),
        owedDrivers: new Set(open.map((f) => f.driverId)).size,
        receivedThisWeek: sum(all.filter((f) => f.received && f.received.at >= monday)),
        late: sum(late),
        lateDrivers: new Set(late.map((f) => f.driverId)).size,
        toCheck: all.filter((f) => f.status === 'to_check').length,
      },
    };
  }

  /**
   * "Mark received": staff checked the MoMo account or took the cash at the office. A late
   * driver can go online again at once. Credit weeks reported with the same MoMo payment
   * are closed with it.
   */
  async received(staff: Staff, ref: string, client: ClientInfo, now = new Date()) {
    return this.prisma.$transaction(async (tx) => {
      const found = await this.find(tx, ref);
      await this.ledger.syncIn(tx, found.driverId, now);
      const r = await tx.driverFeeStatement.findUniqueOrThrow({ where: { id: found.id }, include });
      if (r.receivedAt)
        throw apiError(409, 'ALREADY_RECEIVED', { by: r.receivedBy?.fullName ?? 'Removed staff' });
      if (r.carriedIntoId) throw apiError(404, 'NOT_FOUND');
      const was = feeStatusOf(r, now);
      await tx.driverFeeStatement.update({
        where: { id: r.id },
        data: { receivedAt: now, receivedById: staff.id, ...CLEAR_NOT_FOUND },
      });
      if (r.reportedMomoId)
        await tx.driverFeeStatement.updateMany({
          where: {
            driverId: r.driverId,
            reportedMomoId: r.reportedMomoId,
            receivedAt: null,
            amountP: { lte: 0 },
          },
          data: { receivedAt: now, receivedById: staff.id },
        });
      const unlocks = was === 'late';
      if (r.amountP > 0)
        await this.notifications.notify(tx, {
          userId: r.driverId,
          app: 'driver',
          draft: feeReceived({ amount: toCedis(r.amountP), reference: feeReference(r.number) }),
          dedupeKey: `fee_received:${r.id}`,
        });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'fee.received',
          category: 'payment',
          resource: { type: 'fee', id: r.id, name: feeReference(r.number) },
          outcome: 'success',
          reason: `Marked fee ${feeReference(r.number)} from ${nameOf(r)} received (GH₵ ${toCedis(r.amountP)})${unlocks ? '; driver can go online' : ''}`,
          changes: [
            { field: 'status', label: 'Status', before: STATUS_WORDS[was], after: 'Received' },
            ...(unlocks
              ? [{ field: 'online', label: 'Can go online', before: 'No, fee late', after: 'Yes' }]
              : []),
          ],
          source: 'admin_dashboard',
          client,
          related: { driverId: r.driverId },
        },
        tx,
      );
      return feeOf(
        await tx.driverFeeStatement.findUniqueOrThrow({ where: { id: r.id }, include }),
        now,
      );
    });
  }

  /**
   * "Not received" (D-090): staff could not find the MoMo payment the driver reported. The
   * whole report (every week it covered) goes back to owing or late, with the reason; the
   * driver is told, and cannot send that transaction ID again. A driver it makes late
   * cannot go online the next time they try.
   */
  async notReceived(
    staff: Staff,
    ref: string,
    reasonRaw: string,
    client: ClientInfo,
    now = new Date(),
  ) {
    const reason = reasonRaw.trim();
    if (!reason) throw apiError(422, 'REASON_NEEDED');
    const done = await this.prisma.$transaction(async (tx) => {
      const found = await this.find(tx, ref);
      await tx.$queryRaw`
        SELECT 1 FROM driver_fee_statements WHERE driver_id = ${found.driverId}::uuid FOR UPDATE`;
      const r = await tx.driverFeeStatement.findUniqueOrThrow({ where: { id: found.id }, include });
      if (r.receivedAt)
        throw apiError(409, 'ALREADY_RECEIVED', { by: r.receivedBy?.fullName ?? 'Removed staff' });
      if (r.carriedIntoId) throw apiError(404, 'NOT_FOUND');
      if (!r.reportedAt || !r.reportedMomoId) throw apiError(409, 'NOT_REPORTED');
      const momoId = r.reportedMomoId;
      const covered = await tx.driverFeeStatement.findMany({
        where: { driverId: r.driverId, reportedMomoId: momoId, receivedAt: null },
        select: { id: true, number: true },
      });
      await tx.driverFeeStatement.updateMany({
        where: { id: { in: covered.map((c) => c.id) } },
        data: {
          reportedAt: null,
          reportedMomoId: null,
          reportedAmountP: null,
          notFoundAt: now,
          notFoundMomoId: momoId,
          notFoundReason: reason,
        },
      });
      const locked = (await this.ledger.late(tx, r.driverId, now)).length > 0;
      await this.notifications.notify(tx, {
        userId: r.driverId,
        app: 'driver',
        draft: feeNotFound({ momoId, reason }),
        dedupeKey: `fee_not_found:${r.id}:${momoId}`,
      });
      const refs = covered
        .sort((a, b) => a.number - b.number)
        .map((c) => feeReference(c.number))
        .join(', ');
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'fee.not_received',
          category: 'payment',
          resource: { type: 'fee', id: r.id, name: feeReference(r.number) },
          outcome: 'success',
          reason: `Could not find MoMo payment ${momoId} from ${nameOf(r)} for ${refs}: ${reason}`,
          changes: [
            {
              field: 'status',
              label: 'Status',
              before: STATUS_WORDS.to_check,
              after: locked ? STATUS_WORDS.late : STATUS_WORDS.owing,
            },
            ...(locked
              ? [{ field: 'online', label: 'Can go online', before: 'Yes', after: 'No, fee late' }]
              : []),
          ],
          source: 'admin_dashboard',
          client,
          related: { driverId: r.driverId },
        },
        tx,
      );
      return {
        driverId: r.driverId,
        locked,
        fee: feeOf(
          await tx.driverFeeStatement.findUniqueOrThrow({ where: { id: r.id }, include }),
          now,
        ),
      };
    });
    this.notifications.kick();
    // Late again: offline now (owner, D-090), unless on a trip; the dispatch sweep takes
    // them offline once the trip is over. Looked up here, as dispatch depends on money.
    if (done.locked) await this.takeOfflineIfFree(done.driverId);
    return done.fee;
  }

  private async takeOfflineIfFree(driverId: string) {
    const { DispatchService } = await import('../dispatch/dispatch.service.js');
    const { PresenceService } = await import('../dispatch/presence.service.js');
    const dispatch = this.modules.get(DispatchService, { strict: false });
    if (await dispatch.currentTrip(this.prisma, driverId)) return;
    await this.modules.get(PresenceService, { strict: false }).takeOffline(driverId);
  }

  /** "Remind": once a day, for fees still owed; the driver gets an alert and a list entry. */
  async remind(staff: Staff, ref: string, client: ClientInfo, now = new Date()) {
    return this.prisma.$transaction(async (tx) => {
      const found = await this.find(tx, ref);
      await tx.$queryRaw`SELECT 1 FROM driver_fee_statements WHERE id = ${found.id}::uuid FOR UPDATE`;
      const r = await tx.driverFeeStatement.findUniqueOrThrow({ where: { id: found.id }, include });
      const status = feeStatusOf(r, now);
      if (r.carriedIntoId || r.amountP <= 0 || (status !== 'owing' && status !== 'late'))
        throw apiError(409, 'NOTHING_TO_REMIND');
      if (remindedToday(r, now)) throw apiError(409, 'REMINDED_TODAY');
      await tx.driverFeeStatement.update({ where: { id: r.id }, data: { remindedAt: now } });
      await this.remindDriver(tx, r, status === 'late', now);
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'fee.reminded',
          category: 'payment',
          resource: { type: 'fee', id: r.id, name: feeReference(r.number) },
          outcome: 'success',
          reason: `Reminded ${nameOf(r)} about fee ${feeReference(r.number)}`,
          source: 'admin_dashboard',
          client,
          related: { driverId: r.driverId },
        },
        tx,
      );
      return feeOf({ ...r, remindedAt: now }, now);
    });
  }

  /** "Remind all late": every late fee not reminded today, one record each, linked. */
  async remindLate(staff: Staff, client: ClientInfo, now = new Date()) {
    await this.ledger.syncAll(now);
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.driverFeeStatement.findMany({
        where: {
          amountP: { gt: 0 },
          reportedAt: null,
          receivedAt: null,
          carriedIntoId: null,
          dueOn: { lt: new Date(`${ymd(now)}T00:00:00.000Z`) },
        },
        include,
      });
      const due = rows.filter((r) => !remindedToday(r, now));
      if (due.length)
        await tx.driverFeeStatement.updateMany({
          where: { id: { in: due.map((r) => r.id) } },
          data: { remindedAt: now },
        });
      const correlationId = randomUUID();
      for (const r of due) {
        await this.remindDriver(tx, r, true, now);
        await this.audit.write(
          {
            actor: staffActor(staff),
            action: 'fee.reminded',
            category: 'payment',
            resource: { type: 'fee', id: r.id, name: feeReference(r.number) },
            outcome: 'success',
            reason: `Reminded ${nameOf(r)} about late fee ${feeReference(r.number)} (Remind all late)`,
            source: 'admin_dashboard',
            client,
            correlationId,
            related: { driverId: r.driverId },
          },
          tx,
        );
      }
      return { reminded: due.length, alreadyToday: rows.length - due.length };
    });
  }

  /**
   * Automatic reminders (D-086), run by RemindersRunner from 9:00 Ghana time: every fee
   * still owed whose day it is (autoReminderFor) and that nobody reminded today. One
   * transaction per fee holding its row, so two copies never send twice (and the
   * notification's key is the same as staff "Remind" on that day).
   */
  async autoRemind(now = new Date(), onlyDrivers?: string[]): Promise<{ reminded: number }> {
    // `onlyDrivers`: the end-to-end tests, which share a database across files.
    if (onlyDrivers)
      for (const id of onlyDrivers)
        await this.prisma.$transaction((tx) => this.ledger.syncIn(tx, id, now));
    else await this.ledger.syncAll(now);
    const today = new Date(`${ymd(now)}T00:00:00.000Z`);
    const rows = await this.prisma.driverFeeStatement.findMany({
      where: {
        amountP: { gt: 0 },
        reportedAt: null,
        receivedAt: null,
        carriedIntoId: null,
        dueOn: { gte: addDays(today, -AUTO_REMIND_MAX_DAYS), lte: addDays(today, 1) },
        ...(onlyDrivers && { driverId: { in: onlyDrivers } }),
      },
      select: { id: true, dueOn: true, remindedAt: true },
    });
    let reminded = 0;
    for (const c of rows) {
      if (!autoReminderFor(c.dueOn, now) || remindedToday(c, now)) continue;
      const sent = await this.prisma.$transaction(async (tx) => {
        const [held] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM driver_fee_statements WHERE id = ${c.id}::uuid FOR UPDATE SKIP LOCKED`;
        if (!held) return false;
        const r = await tx.driverFeeStatement.findUniqueOrThrow({ where: { id: c.id }, include });
        const due = autoReminderFor(r.dueOn, now);
        const status = feeStatusOf(r, now);
        if (!due || remindedToday(r, now) || (status !== 'owing' && status !== 'late'))
          return false;
        await tx.driverFeeStatement.update({ where: { id: r.id }, data: { remindedAt: now } });
        await this.remindDriver(tx, r, due.late, now);
        await this.audit.write(
          {
            actor: REMINDERS,
            action: 'fee.reminded',
            category: 'payment',
            resource: { type: 'fee', id: r.id, name: feeReference(r.number) },
            outcome: 'success',
            reason: `Automatic reminder to ${nameOf(r)} about ${due.late ? 'late ' : ''}fee ${feeReference(r.number)}`,
            source: 'background_job',
            related: { driverId: r.driverId },
          },
          tx,
        );
        return true;
      });
      if (sent) reminded++;
    }
    return { reminded };
  }

  private async find(tx: Prisma.TransactionClient, ref: string) {
    const number = feeNumberOf(ref);
    const found =
      number === null
        ? null
        : await tx.driverFeeStatement.findUnique({
            where: { number },
            select: { id: true, driverId: true, amountP: true },
          });
    if (!found || found.amountP <= 0) throw apiError(404, 'NOT_FOUND');
    return found;
  }
}
