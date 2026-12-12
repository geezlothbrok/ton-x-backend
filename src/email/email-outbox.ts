import { Injectable } from '@nestjs/common';
import { CryptoService } from '../crypto/crypto.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { NotificationsQueue } from '../notifications/notifications.queue.js';

type Db = Pick<Prisma.TransactionClient, 'emailOutbox' | 'customerProfile'>;

/**
 * Puts emails in the outbox (D-100), in the caller's transaction: the email exists only if
 * what it is about was saved, and the notifications worker sends it after the commit, with
 * retries. Call `kick()` after the commit to send at once (otherwise within 5 seconds).
 */
@Injectable()
export class EmailOutbox {
  constructor(
    private readonly crypto: CryptoService,
    private readonly queue: NotificationsQueue,
  ) {}

  /** A staff email (invite, password reset). Its text holds a one-time link: encrypted. */
  async staff(
    db: Db,
    e: { kind: 'staff_invite' | 'staff_reset'; to: string; subject: string; text: string },
  ) {
    await db.emailOutbox.create({
      data: {
        kind: e.kind,
        to: e.to,
        subject: e.subject,
        textEnc: this.crypto.encrypt(Buffer.from(e.text, 'utf8')),
      },
    });
  }

  /**
   * The receipt of a trip that just completed, if the customer gave an email and kept
   * "Email receipts" on (checked again when it is sent). Once per trip.
   */
  async receipt(db: Db, b: { id: string; customerId: string }) {
    const p = await db.customerProfile.findUnique({
      where: { userId: b.customerId },
      select: { email: true, emailReceipts: true },
    });
    if (!p?.email || !p.emailReceipts) return;
    await db.emailOutbox.createMany({
      data: [{ kind: 'receipt', bookingId: b.id }],
      skipDuplicates: true,
    });
  }

  /** Send soon (after the transaction committed). */
  kick() {
    void this.queue.kick();
  }
}
