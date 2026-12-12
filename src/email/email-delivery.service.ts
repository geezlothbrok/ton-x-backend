import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { oneRunAtATime } from '../common/one-run.js';
import { tripNumber } from '../bookings/trip-number.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import type { EmailOutbox as Row } from '../generated/prisma/client.js';
import { MAX_ATTEMPTS, nextTry } from '../notifications/notification.rules.js';
import { NotificationsQueue } from '../notifications/notifications.queue.js';
import { ReceiptsService } from '../receipts/receipts.service.js';
import { EmailSender, type Email } from './email.js';
import { receiptEmail } from './email.rules.js';

const LEASE_S = 60;
const BATCH = 20;

type Outcome =
  { status: 'sent' } | { status: 'skipped'; why: string } | { status: 'retry'; why: string };

/**
 * Sends the email outbox (D-100) on the notifications worker: claims a batch with
 * `FOR UPDATE SKIP LOCKED`, sends each, and tries a failure again after 30 s, 2 min,
 * 10 min and 1 hour, as texts and pushes. A staff email's text is wiped once it is done.
 */
@Injectable()
export class EmailDeliveryService implements OnModuleInit {
  private readonly logger = new Logger('Email');
  private readonly runner = oneRunAtATime(() => this.drain());

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: NotificationsQueue,
    private readonly crypto: CryptoService,
    private readonly sender: EmailSender,
    private readonly receipts: ReceiptsService,
  ) {}

  onModuleInit() {
    this.queue.on(async () => {
      await this.run();
    });
  }

  /**
   * Sends everything due now; answers how many were handled. One run at a time per copy; a
   * call during a run gets one more run after it.
   */
  run(): Promise<number> {
    return this.runner();
  }

  private async drain() {
    let handled = 0;
    for (;;) {
      const ids = await this.claim();
      if (!ids.length) return handled;
      for (const id of ids) {
        await this.deliver(id).catch((e: Error) =>
          this.logger.warn(`Email ${id} could not be saved: ${e.message}`),
        );
        handled += 1;
      }
    }
  }

  private async claim(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE email_outbox
         SET status = 'sending', locked_until = now() + make_interval(secs => ${LEASE_S}),
             attempts = attempts + 1, updated_at = now()
       WHERE id IN (
         SELECT id FROM email_outbox
          -- The app's clock, which wrote next_attempt_at: the database's may be a little
          -- behind and would leave a row made just now for the next sweep.
          WHERE (status = 'queued' AND next_attempt_at <= ${new Date()})
             OR (status = 'sending' AND locked_until < now())
          ORDER BY next_attempt_at
          LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED)
      RETURNING id`;
    return rows.map((r) => r.id);
  }

  private async deliver(id: string) {
    const row = await this.prisma.emailOutbox.findUnique({ where: { id } });
    if (!row || row.status !== 'sending') return;
    const now = new Date();
    let out: Outcome;
    try {
      const email = await this.compose(row, now);
      if ('skip' in email) out = { status: 'skipped', why: email.skip };
      else {
        await this.sender.send(email);
        out = { status: 'sent' };
      }
    } catch (e) {
      out = { status: 'retry', why: (e as Error).message.slice(0, 200) };
    }
    const next =
      out.status === 'retry' && row.attempts < MAX_ATTEMPTS ? nextTry(row.attempts, now) : null;
    // Done for good: the text with its one-time link is not kept.
    const done = { lockedUntil: null, textEnc: null };
    await this.prisma.emailOutbox.update({
      where: { id },
      data:
        out.status === 'sent'
          ? { ...done, status: 'sent', sentAt: now, lastError: null }
          : out.status === 'skipped'
            ? { ...done, status: 'skipped', lastError: out.why }
            : next
              ? { status: 'queued', nextAttemptAt: next, lockedUntil: null, lastError: out.why }
              : { ...done, status: 'failed', lastError: out.why },
    });
  }

  private async compose(row: Row, now: Date): Promise<Email | { skip: string }> {
    if (row.kind !== 'receipt') {
      if (!row.to || !row.subject || !row.textEnc) return { skip: 'no_text' };
      return {
        to: row.to,
        subject: row.subject,
        text: this.crypto.decrypt(row.textEnc).toString('utf8'),
      };
    }
    const b = row.bookingId
      ? await this.prisma.booking.findUnique({
          where: { id: row.bookingId },
          select: { number: true, customerId: true, customer: { select: { deletedAt: true } } },
        })
      : null;
    if (!b || b.customer.deletedAt) return { skip: 'no_trip' };
    const p = await this.prisma.customerProfile.findUnique({
      where: { userId: b.customerId },
      select: { email: true, emailReceipts: true, fullName: true, businessName: true },
    });
    // Read when sent: an email removed or "Email receipts" turned off since then wins.
    if (!p?.email) return { skip: 'no_email' };
    if (!p.emailReceipts) return { skip: 'switched_off' };
    const made = await this.receipts.make(b.customerId, tripNumber(b.number), now);
    return {
      to: p.email,
      ...receiptEmail({
        name: p.fullName,
        trip: made.trip.id,
        from: made.trip.pickup.title,
        to: made.trip.dropoff.title,
        on: new Date(made.trip.createdAt),
        total: made.trip.price.total,
      }),
      attachments: [
        { fileName: made.fileName, contentType: 'application/pdf', content: made.file },
      ],
    };
  }
}
