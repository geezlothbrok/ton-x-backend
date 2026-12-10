import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { testPrisma } from '../setup/prisma.js';

/**
 * The audit log's guarantees live in the database (migration *_people_and_access), so they
 * hold whatever code writes to it. These tests talk to the table directly.
 */
describe('audit log (database rules)', () => {
  let db: PrismaClient;

  const event = (over: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    actorType: 'admin' as const,
    actorRole: 'Owner',
    actorName: 'Test Owner',
    action: 'customer.blocked',
    category: 'account' as const,
    resourceType: 'customer',
    resourceId: randomUUID(),
    outcome: 'success' as const,
    source: 'admin_dashboard' as const,
    changes: [{ field: 'blocked', label: 'Blocked', before: 'No', after: 'Yes' }],
    ...over,
  });

  const breaks = () =>
    db.$queryRaw<{ break_seq: bigint; problem: string }[]>`SELECT * FROM audit_chain_breaks()`;

  // The table is shared with test files running at the same time (the global setup empties
  // it once per run), so these tests never empty it or assume nothing else writes.
  beforeAll(() => {
    db = testPrisma();
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('links each record to the one before it, starting from 64 zeros', async () => {
    await db.auditEvent.create({ data: event() });
    const first = await db.auditEvent.findFirstOrThrow({ orderBy: { seq: 'asc' } });
    expect(first.prevHash).toBe('0'.repeat(64));
    // In one transaction the chain lock is held throughout, so b directly follows a.
    const [a, b] = await db.$transaction(async (tx) => [
      await tx.auditEvent.create({ data: event() }),
      await tx.auditEvent.create({ data: event() }),
    ]);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.prevHash).toBe(a.hash);
    expect(b.seq > a.seq).toBe(true);
    await expect(breaks()).resolves.toEqual([]);
  });

  it('ignores the time, position and hashes a caller tries to set', async () => {
    const forged = await db.auditEvent.create({
      data: event({
        occurredAt: new Date('2020-01-01T00:00:00Z'),
        seq: 1n,
        prevHash: 'f'.repeat(64),
        hash: 'e'.repeat(64),
      }),
    });
    expect(Date.now() - forged.occurredAt.getTime()).toBeLessThan(60_000);
    expect(forged.hash).not.toBe('e'.repeat(64));
    expect(forged.prevHash).not.toBe('f'.repeat(64));
    await expect(breaks()).resolves.toEqual([]);
  });

  it('refuses to change a record', async () => {
    const a = await db.auditEvent.create({ data: event() });
    await expect(
      db.auditEvent.update({ where: { id: a.id }, data: { reason: 'edited' } }),
    ).rejects.toThrow(/cannot be changed/);
  });

  it('refuses to delete a record younger than 90 days', async () => {
    const a = await db.auditEvent.create({ data: event() });
    await expect(db.auditEvent.delete({ where: { id: a.id } })).rejects.toThrow(/90 days/);
  });

  it('a retried write with the same event id is not recorded twice', async () => {
    const e = event();
    await db.auditEvent.create({ data: e });
    await expect(db.auditEvent.create({ data: e })).rejects.toThrow();
    await expect(db.auditEvent.count({ where: { id: e.id } })).resolves.toBe(1);
  });

  it('keeps one unbroken chain when many requests write at once', async () => {
    await Promise.all(
      Array.from({ length: 20 }, () =>
        db.$transaction(async (tx) => {
          await tx.auditEvent.create({ data: event() });
        }),
      ),
    );
    await expect(breaks()).resolves.toEqual([]);
  });

  it('the tamper check finds a record edited behind the rules', async () => {
    const victim = await db.auditEvent.create({ data: event({ reason: 'original' }) });
    await db.auditEvent.create({ data: event() });
    // Only a database superuser can switch the rules off; the check must still notice.
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.$executeRaw`UPDATE audit_events SET reason = 'edited' WHERE id = ${victim.id}::uuid`;
    });
    const found = await breaks();
    expect(found).toEqual([{ break_seq: victim.seq, break_id: victim.id, problem: 'changed' }]);
  });
});
