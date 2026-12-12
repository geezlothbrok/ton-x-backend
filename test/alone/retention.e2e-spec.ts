import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { AuditService } from '../../src/audit/audit.service.js';
import { RetentionService } from '../../src/retention/retention.service.js';
import { StorageService } from '../../src/storage/storage.service.js';
import { createTestApp } from '../setup/app.js';
import { fakeJpeg, registeredDriver, truckTypeId } from '../setup/drivers.js';
import { testPrisma } from '../setup/prisma.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';

let ipCount = 0;
const nextIp = () => `10.19.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const STAFF_IP = '10.19.250.1';
const DAY = 86_400_000;

type Staff = Awaited<ReturnType<typeof staffSignIn>>;
type Detail = {
  status: string;
  hold?: { by: string; at: string; reason: string };
  deletesOn?: string;
  canHold: boolean;
};

/**
 * Deletion after the kept time (D-035, D-036, D-088): finished complaints 21 days on with
 * their photos and notifications unless an owner holds them, and audit records after 90
 * days. Alone: it deletes audit records other files may be reading.
 */
describe('retention and legal hold (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let retention: RetentionService;
  let owner: Staff;
  let support: Staff;

  beforeAll(async () => {
    ctx = await createTestApp();
    retention = ctx.app.get(RetentionService);
    const o = await createStaff(ctx, {
      permissions: ['complaints.view', 'complaints.handle', 'complaints.evidence'],
      role: 'owner',
      name: 'Olu Owner',
    });
    const s = await createStaff(ctx, {
      permissions: ['complaints.view', 'complaints.handle', 'complaints.evidence'],
      role: 'support',
      name: 'Esi Support',
    });
    owner = await staffSignIn(ctx, STAFF_IP, o);
    support = await staffSignIn(ctx, STAFF_IP, s);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  /** A complaint from the app with one uploaded photo; returns its id and the file's key. */
  async function complaint(who: SignedInUser) {
    const bytes = fakeJpeg(2052);
    const info = {
      id: `ph-ret-${randomBytes(4).toString('hex')}`,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      takenAt: new Date().toISOString(),
      bytes: bytes.length,
    };
    const c = (
      await who.as
        .post('/complaints')
        .send({
          categoryId: 'other',
          description: 'The driver was rude at the gate and left early.',
          photos: [info],
        })
        .expect(201)
    ).body as { id: string };
    const link = (
      await who.as
        .post(`/complaints/${c.id}/photos/link`)
        .send({ id: info.id, sha256: info.sha256 })
        .expect(200)
    ).body as { url: string; headers: Record<string, string> };
    await request(ctx.http)
      .put(link.url)
      .set('Content-Type', 'image/jpeg')
      .set(link.headers)
      .send(bytes)
      .expect(200);
    await who.as.post(`/complaints/${c.id}/photos/${info.id}/uploaded`).expect(200);
    const p = await ctx.prisma.complaintPhoto.findFirstOrThrow({ where: { complaintId: c.id } });
    return { id: c.id, key: p.storageKey! };
  }

  /** Moves everything that happened on the complaint `days` back in time. */
  async function age(id: string, days: number) {
    const by = `${days} days`;
    await ctx.prisma.$executeRaw`
      UPDATE complaints SET created_at = created_at - ${by}::interval WHERE id = ${id}::uuid`;
    await ctx.prisma.$executeRaw`
      UPDATE complaint_events SET at = at - ${by}::interval WHERE complaint_id = ${id}::uuid`;
    await ctx.prisma.$executeRaw`
      UPDATE complaint_messages SET at = at - ${by}::interval WHERE complaint_id = ${id}::uuid`;
  }

  const detail = async (as: Staff, id: string) =>
    (await as.get(`/admin/complaints/${id}`).expect(200)).body as Detail;

  it('deletes finished complaints 21 days on, unless an owner holds them', async () => {
    const ama = await phoneSignIn(ctx, nextIp(), 'customer');
    const old = await complaint(ama);
    const held = await complaint(ama);
    const recent = await complaint(ama);
    const open = await complaint(ama);

    // Support writes to Ama (a notification that opens the complaint), then it is closed.
    for (const c of [old, held, recent]) {
      await support
        .post(`/admin/complaints/${c.id}/messages`)
        .send({ to: 'person', text: 'Thank you, we are looking into it.' })
        .expect(200);
      await ama.as.post(`/complaints/${c.id}/close`).expect(200);
    }
    expect(
      await ctx.prisma.notification.count({
        where: { kind: 'complaint_update', link: { path: ['params', 'id'], equals: old.id } },
      }),
    ).toBe(1);

    // A finished complaint says when it goes; an open one does not.
    const fresh = await detail(owner, recent.id);
    expect(fresh.canHold).toBe(true);
    expect(fresh.hold).toBeUndefined();
    const goes = new Date(fresh.deletesOn!).getTime();
    expect(Math.abs(goes - (Date.now() + 21 * DAY))).toBeLessThan(60_000);
    expect((await detail(owner, open.id)).deletesOn).toBeUndefined();
    expect((await detail(support, recent.id)).canHold).toBe(false);

    // Only an owner holds, and always with a reason; a refusal is a security record.
    await support
      .post(`/admin/complaints/${held.id}/hold`)
      .send({ reason: 'Police case' })
      .expect(403, { code: 'NOT_ALLOWED' });
    expect(
      await ctx.prisma.auditEvent.count({
        where: { action: 'access.denied', resourceId: held.id, security: true },
      }),
    ).toBe(1);
    await owner
      .post(`/admin/complaints/${held.id}/hold`)
      .send({ reason: '  ' })
      .expect(422, { code: 'REASON_NEEDED' });
    await owner
      .post(`/admin/complaints/${held.id}/hold/lift`)
      .send({ reason: 'Nothing to lift' })
      .expect(409, { code: 'NOT_HELD' });
    const before = (await detail(owner, held.id)) as Detail & { updatedAt: string };
    const placed = (
      await owner
        .post(`/admin/complaints/${held.id}/hold`)
        .send({ reason: 'Police case GH-2291' })
        .expect(200)
    ).body as Detail & { updatedAt: string };
    expect(placed.hold).toMatchObject({ by: 'Olu Owner', reason: 'Police case GH-2291' });
    expect(placed.deletesOn).toBeUndefined();
    // Holding is not handling: someone's status change based on the old view still works.
    expect(placed.updatedAt).toBe(before.updatedAt);
    await owner
      .post(`/admin/complaints/${held.id}/hold`)
      .send({ reason: 'Again' })
      .expect(409, { code: 'ALREADY_HELD' });
    expect(
      await ctx.prisma.auditEvent.findFirst({
        where: { action: 'complaint.hold_placed', resourceId: held.id },
      }),
    ).toMatchObject({ actorName: 'Olu Owner', reason: 'Police case GH-2291' });

    await age(old.id, 22);
    await age(held.id, 22);
    await age(open.id, 60);
    await age(recent.id, 20);

    await retention.complaints();

    // The old one is gone with its messages, photo file and notification, and recorded.
    expect(await ctx.prisma.complaint.findUnique({ where: { id: old.id } })).toBeNull();
    await ama.as.get(`/complaints/${old.id}`).expect(404);
    expect(await ctx.prisma.complaintMessage.count({ where: { complaintId: old.id } })).toBe(0);
    await expect(ctx.storage.read(old.key)).rejects.toThrow();
    expect(
      await ctx.prisma.notification.count({
        where: { kind: 'complaint_update', link: { path: ['params', 'id'], equals: old.id } },
      }),
    ).toBe(0);
    const gone = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'complaint.deleted', resourceId: old.id },
    });
    expect(gone).toMatchObject({
      actorType: 'system',
      actorName: 'Automatic deletion',
      source: 'background_job',
      customerId: ama.userId,
    });
    expect(gone.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'photos', after: '1' }),
        expect.objectContaining({ field: 'messages', after: '1' }),
        expect.objectContaining({ field: 'notifications', after: '1' }),
      ]),
    );

    // Held, too recent, and open ones stay, files included.
    for (const c of [held, recent, open])
      expect(await ctx.prisma.complaint.findUnique({ where: { id: c.id } })).not.toBeNull();
    expect((await ctx.storage.read(held.key)).length).toBeGreaterThan(0);

    // Lifted: the 21 days already passed, so the next sweep deletes it.
    await support
      .post(`/admin/complaints/${held.id}/hold/lift`)
      .send({ reason: 'Case closed' })
      .expect(403);
    const lifted = (
      await owner
        .post(`/admin/complaints/${held.id}/hold/lift`)
        .send({ reason: 'Police closed the case' })
        .expect(200)
    ).body as Detail;
    expect(lifted.hold).toBeUndefined();
    expect(new Date(lifted.deletesOn!).getTime()).toBeLessThan(Date.now());
    await retention.complaints();
    expect(await ctx.prisma.complaint.findUnique({ where: { id: held.id } })).toBeNull();
    await expect(ctx.storage.read(held.key)).rejects.toThrow();
    expect(
      await ctx.prisma.auditEvent.count({
        where: { action: 'complaint.hold_lifted', resourceId: held.id },
      }),
    ).toBe(1);
  });

  it('deletes audit records older than 90 days, oldest first, and records it', async () => {
    // Records written so far are made 100 days old (the test database lets the test
    // switch off the guard; the application never can).
    await support.get('/admin/complaints').expect(200);
    const [{ last }] = await ctx.prisma.$queryRaw<{ last: bigint }[]>`
      SELECT max(seq) AS last FROM audit_events`;
    // As the owner: the API's own user can never switch the guard off (D-104).
    const owner = testPrisma();
    await owner.$transaction([
      owner.$executeRawUnsafe('ALTER TABLE audit_events DISABLE TRIGGER audit_events_no_change'),
      owner.$executeRaw`
        UPDATE audit_events SET occurred_at = occurred_at - interval '100 days'
        WHERE seq <= ${last}`,
      owner.$executeRawUnsafe('ALTER TABLE audit_events ENABLE TRIGGER audit_events_no_change'),
    ]);
    await owner.$disconnect();
    // The API's user cannot.
    await expect(
      ctx.prisma.$executeRawUnsafe(
        'ALTER TABLE audit_events DISABLE TRIGGER audit_events_no_change',
      ),
    ).rejects.toThrow(/must be owner/);
    // A record made now stays.
    await ctx.app.get(AuditService).write({
      actor: { type: 'system', role: 'Tests', name: 'Retention test' },
      action: 'test.kept',
      category: 'system',
      resource: { type: 'test', id: 'retention' },
      outcome: 'success',
      source: 'background_job',
    });
    const keptFrom = await ctx.prisma.auditEvent.count({ where: { seq: { gt: last } } });

    // The database itself still refuses to delete a young record.
    await expect(
      ctx.prisma
        .$executeRaw`DELETE FROM audit_events WHERE seq = (SELECT max(seq) FROM audit_events)`,
    ).rejects.toThrow(/kept for 90 days/);

    let deleted = 0;
    for (let n = await retention.auditRecords(); n > 0; n = await retention.auditRecords())
      deleted += n;
    expect(deleted).toBeGreaterThan(0);
    expect(await ctx.prisma.auditEvent.count({ where: { seq: { lte: last } } })).toBe(0);
    // What stays: the newer records, plus one "deleted" record per sweep that deleted any.
    const rows = await ctx.prisma.auditEvent.findMany({
      where: { action: 'audit.records_deleted' },
      orderBy: { seq: 'asc' },
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ actorName: 'Automatic deletion', category: 'system' });
    expect(rows[0].changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'count' })]),
    );
    expect(
      await ctx.prisma.auditEvent.count({ where: { seq: { gt: last } } }),
    ).toBeGreaterThanOrEqual(keptFrom);

    // The chain that is left has no breaks.
    const [{ n }] = await ctx.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM audit_chain_breaks(0, 100000)`;
    expect(n).toBe(0);
  });
  it('deletes finished email records 30 days after they were made', async () => {
    const old = new Date(Date.now() - 31 * DAY);
    const made = (status: 'sent' | 'failed' | 'skipped' | 'queued', createdAt: Date) =>
      ctx.prisma.emailOutbox.create({
        data: {
          kind: 'staff_reset',
          to: 'retention@example.test',
          status,
          createdAt,
          // A retry an hour away: the app's sender (every 5 s) must not send the queued one
          // before the sweep looks at it.
          nextAttemptAt: new Date(Date.now() + 3_600_000),
        },
        select: { id: true },
      });
    const oldSent = await made('sent', old);
    const oldFailed = await made('failed', old);
    const oldSkipped = await made('skipped', old);
    const oldQueued = await made('queued', old);
    const newSent = await made('sent', new Date(Date.now() - 29 * DAY));

    expect(await retention.oldEmails()).toBeGreaterThanOrEqual(3);
    const left = await ctx.prisma.emailOutbox.findMany({
      where: { id: { in: [oldSent, oldFailed, oldSkipped, oldQueued, newSent].map((r) => r.id) } },
      select: { id: true },
    });
    // Still waiting to be sent, or not 30 days old yet: kept.
    expect(left.map((r) => r.id).sort()).toEqual([oldQueued.id, newSent.id].sort());
    const record = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'email.records_deleted' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(record).toMatchObject({ actorRole: 'Retention', category: 'system' });
    // Nothing more to delete: no record.
    expect(await retention.oldEmails()).toBe(0);
    await ctx.prisma.emailOutbox.deleteMany({ where: { id: { in: left.map((r) => r.id) } } });
  });

  it('removes stored files no record points to, after a day, and only in its own folders', async () => {
    const storage = ctx.app.get(StorageService);
    // A driver's papers: stored files with rows.
    const { driver } = await registeredDriver(ctx, nextIp());
    const kept = await ctx.prisma.driverFile.findFirstOrThrow({
      where: { driverId: driver.userId },
    });
    const tag = randomBytes(4).toString('hex');
    // A customer's photo of the goods (D-110): stored with a row, so it stays too.
    const customer = await phoneSignIn(ctx, nextIp(), 'customer');
    const booking = await ctx.prisma.booking.create({
      data: {
        customerId: customer.userId,
        truckTypeId: await truckTypeId(ctx),
        goodsKind: 'food',
        weight: 'under_1t',
        helpers: 0,
        distanceM: 12_000,
        durationS: 1800,
        estimate: true,
        baseFareP: 10_000,
        distanceFareP: 12_000,
        helpersFareP: 0,
        subtotalP: 22_000,
        totalP: 22_000,
        feeBasisPoints: 1500,
        idempotencyKey: `leftover-${tag}`,
        requestHash: 'test',
      },
    });
    const loadKey = `trips/${booking.id}/load/${tag}.jpg`;
    await storage.put(loadKey, fakeJpeg(2048), 'image/jpeg');
    await ctx.prisma.bookingPhoto.create({
      data: {
        bookingId: booking.id,
        storageKey: loadKey,
        contentType: 'image/jpeg',
        sizeBytes: 2048,
        sha256: createHash('sha256').update(loadKey).digest('hex'),
      },
    });
    const leftover = `trips/leftover-${tag}/photo.jpg`;
    const outside = `elsewhere/leftover-${tag}.jpg`;
    await storage.put(leftover, fakeJpeg(2048), 'image/jpeg');
    await storage.put(outside, fakeJpeg(2048), 'image/jpeg');

    // Only this test's folders (the test store keeps old files from earlier runs).
    const mine = [`trips/leftover-${tag}/`, `drivers/${driver.userId}/`, `trips/${booking.id}/`];
    // Written just now: kept, even with no row.
    expect(await retention.leftoverFiles(new Date(), mine)).toBe(0);
    await expect(storage.read(leftover)).resolves.toBeDefined();

    // A day on: the leftover goes; the driver's papers have rows and stay.
    const dayOn = new Date(Date.now() + 25 * 3_600_000);
    expect(await retention.leftoverFiles(dayOn, mine)).toBe(1);
    await expect(storage.read(leftover)).rejects.toThrow();
    // Folders outside the app's own are never looked at.
    expect(await retention.leftoverFiles(dayOn, ['elsewhere/'])).toBe(0);
    await expect(storage.read(kept.storageKey)).resolves.toBeDefined();
    await expect(storage.read(loadKey)).resolves.toBeDefined();
    await expect(storage.read(outside)).resolves.toBeDefined();
    const record = await ctx.prisma.auditEvent.findFirst({
      where: { action: 'storage.leftovers_deleted' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(record?.actorRole).toBe('Retention');
    await storage.removeQuietly([outside]);
  });
});
