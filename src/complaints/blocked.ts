import { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../database/prisma.service.js';

type Db = PrismaService | Prisma.TransactionClient;

/**
 * Whether two people blocked each other, either way (D-018): dispatch never matches them,
 * staff cannot give one the other's load, and chat between them is closed.
 */
export async function blockedBetween(db: Db, a: string, b: string | null | undefined) {
  if (!b || a === b) return false;
  const found = await db.userBlock.findFirst({
    where: {
      active: true,
      OR: [
        { blockerId: a, blockedId: b },
        { blockerId: b, blockedId: a },
      ],
    },
    select: { id: true },
  });
  return found !== null;
}

/** SQL for dispatch searches: no block either way between `driver` and `customer`. */
export const notBlockedSql = (driver: Prisma.Sql, customer: string) => Prisma.sql`
  NOT EXISTS (SELECT 1 FROM user_blocks ub WHERE ub.active
    AND ((ub.blocker_id = ${driver} AND ub.blocked_id = ${customer}::uuid)
      OR (ub.blocker_id = ${customer}::uuid AND ub.blocked_id = ${driver})))`;
