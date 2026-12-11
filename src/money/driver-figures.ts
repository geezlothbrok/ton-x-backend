import type { PrismaService } from '../database/prisma.service.js';
import { ACCEPT_WINDOW_DAYS, acceptedPctOf } from './score.rules.js';

/**
 * "Loads accepted" for some drivers, the same figure in the driver app (DScore) and admin
 * dispatch: offers sent in the last 30 days. Drivers never asked in that time are left out.
 */
export async function acceptedShares(
  db: Pick<PrismaService, 'bookingOffer'>,
  driverIds: string[],
  now = new Date(),
): Promise<Map<string, number>> {
  const rows = await db.bookingOffer.groupBy({
    by: ['driverId', 'status'],
    where: {
      driverId: { in: driverIds },
      sentAt: { gt: new Date(now.getTime() - ACCEPT_WINDOW_DAYS * 86_400_000) },
      status: { in: ['accepted', 'declined', 'expired'] },
    },
    _count: true,
  });
  const out = new Map<string, number>();
  for (const id of driverIds) {
    const share = acceptedPctOf(
      rows.filter((r) => r.driverId === id).map((r) => ({ status: r.status, count: r._count })),
    );
    if (share !== null) out.set(id, share);
  }
  return out;
}
