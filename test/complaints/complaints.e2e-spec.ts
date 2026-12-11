import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { createTestApp } from '../setup/app.js';
import { eventually } from '../setup/wait.js';
import { createStaff, phoneSignIn, staffSignIn, type SignedInUser } from '../setup/clients.js';
import { uniquePlate } from '../setup/drivers.js';

const ABOSSEY = { latitude: 5.5568, longitude: -0.2253 };
const COMMUNITY_1 = { latitude: 5.6698, longitude: -0.0166 };
const KM = 0.009;
const north = (km: number) => ({
  latitude: ABOSSEY.latitude + km * KM,
  longitude: ABOSSEY.longitude,
});
const point = (c: { latitude: number; longitude: number }, agoSec = 0) => ({
  latitude: c.latitude,
  longitude: c.longitude,
  accuracy: 10,
  heading: 90,
  speed: 5,
  at: new Date(Date.now() - agoSec * 1000).toISOString(),
});
const place = (title: string, coord: { latitude: number; longitude: number }) => ({
  id: `p-${title}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});
const key = () => `k_${randomBytes(9).toString('base64url')}`;

let ipCount = 0;
const nextIp = () => `10.9.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const STAFF_IP = '10.9.250.1';

/** A small JPEG-looking file and what the app says about it. */
function photo() {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(2048)]);
  return {
    bytes,
    info: {
      id: `ph-test-${randomBytes(4).toString('hex')}`,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      takenAt: new Date().toISOString(),
      bytes: bytes.length,
    },
  };
}

type Staff = Awaited<ReturnType<typeof staffSignIn>>;

/** Complaints and safety (D-018, D-060): complaints, the desk, reviews, blocks and truck flags. */
describe('complaints and safety (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let owner: Staff;
  let ownerId: string;
  let support: Staff;
  let supportId: string;
  let viewer: Staff;
  let viewerId: string;
  let noEvidence: Staff;
  const tag = randomBytes(3).toString('hex');

  beforeAll(async () => {
    ctx = await createTestApp();
    const o = await createStaff(ctx, {
      permissions: [
        'complaints.view',
        'complaints.handle',
        'complaints.evidence',
        'complaints.escalated',
        'complaints.moderate',
        'complaints.categories',
        'bookings.view',
        'bookings.assign',
      ],
      role: 'owner',
      name: 'Olu Owner',
    });
    const s = await createStaff(ctx, {
      permissions: [
        'complaints.view',
        'complaints.handle',
        'complaints.evidence',
        'complaints.moderate',
      ],
      role: 'support',
      name: 'Esi Support',
    });
    const v = await createStaff(ctx, { permissions: ['complaints.view'] });
    const n = await createStaff(ctx, { permissions: ['complaints.view', 'complaints.handle'] });
    ownerId = o.id;
    viewerId = v.id;
    supportId = s.id;
    owner = await staffSignIn(ctx, STAFF_IP, o);
    support = await staffSignIn(ctx, STAFF_IP, s);
    viewer = await staffSignIn(ctx, STAFF_IP, v);
    noEvidence = await staffSignIn(ctx, STAFF_IP, n);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  async function truckType() {
    const full = `Test complaints ${randomBytes(3).toString('hex')}`;
    const t = await ctx.prisma.truckType.create({
      data: {
        name: full,
        nameKey: full.toLowerCase(),
        category: 'light',
        canCarry: 'Up to 1.5 tonnes',
        goodFor: 'Tests',
        hidden: false,
        sortOrder: 0,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });
    return t.id;
  }

  async function customer(fullName: string) {
    const c = await phoneSignIn(ctx, nextIp(), 'customer');
    await ctx.prisma.customerProfile.update({ where: { userId: c.userId }, data: { fullName } });
    return c;
  }

  async function driver(typeId: string, fullName: string) {
    const d = await phoneSignIn(ctx, nextIp(), 'driver');
    const plate = uniquePlate().replace(/[\s-]/g, '');
    const v = await ctx.prisma.vehicle.create({
      data: {
        truckTypeId: typeId,
        plate,
        activePlate: plate,
        year: 2018,
        colour: 'White',
        maxLoadKg: 1500,
        owner: 'driver',
        maxDistanceKm: 300,
        cargoTypes: ['general', 'building'],
        capabilitiesVerifiedAt: new Date(),
      },
    });
    await ctx.prisma.driverProfile.update({
      where: { userId: d.userId },
      data: {
        fullName,
        approval: 'approved',
        submittedAt: new Date(),
        approvedAt: new Date(),
        vehicleId: v.id,
        longTrips: true,
        journeys: {
          create: {
            maxDistanceKm: null,
            maxHours: 8,
            journeyTypes: ['local', 'intercity'],
            regions: ['Greater Accra'],
            routes: '',
          },
        },
      },
    });
    return { ...d, plate, vehicleId: v.id };
  }

  /** A trip between the two, written straight to the database ("TX-…"). */
  async function tripBetween(
    c: SignedInUser,
    d: Awaited<ReturnType<typeof driver>>,
    typeId: string,
    status: 'completed' | 'accepted' = 'completed',
  ) {
    const now = new Date();
    const b = await ctx.prisma.booking.create({
      data: {
        customerId: c.userId,
        truckTypeId: typeId,
        status,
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
        idempotencyKey: key(),
        requestHash: 'test',
        driverId: d.userId,
        vehicleId: d.vehicleId,
        acceptedAt: now,
        pinEnc: ctx.crypto.encrypt(Buffer.from('1234')),
        ...(status === 'completed' && {
          arrivedPickupAt: now,
          loadedAt: now,
          arrivedDropoffAt: now,
          deliveredAt: now,
          receivedBy: 'Receiver',
          signature: 'M10 20 L30 40',
          completedAt: now,
        }),
        stops: {
          create: [
            {
              seq: 0,
              kind: 'pickup',
              title: 'Abossey Okai Market',
              subtitle: 'Accra',
              area: 'Abossey Okai',
              lat: ABOSSEY.latitude,
              lng: ABOSSEY.longitude,
            },
            {
              seq: 1,
              kind: 'dropoff',
              title: 'Community 1',
              subtitle: 'Tema',
              area: 'Tema',
              lat: COMMUNITY_1.latitude,
              lng: COMMUNITY_1.longitude,
            },
          ],
        },
      },
    });
    return { id: `TX-${b.number}`, bookingId: b.id };
  }

  async function sendPhoto(who: SignedInUser, complaintId: string, p: ReturnType<typeof photo>) {
    const link = (
      await who.as
        .post(`/complaints/${complaintId}/photos/link`)
        .send({ id: p.info.id, sha256: p.info.sha256 })
        .expect(200)
    ).body as { url: string; headers: Record<string, string> };
    expect(link.url).toMatch(/^\/api\/v1\/complaint-photos\//);
    await request(ctx.http)
      .put(link.url)
      .set('Content-Type', 'image/jpeg')
      .set(link.headers)
      .send(p.bytes)
      .expect(200, { ok: true });
    await who.as
      .post(`/complaints/${complaintId}/photos/${p.info.id}/uploaded`)
      .expect(200, { ok: true });
  }

  const detail = async (as: Staff, id: string) =>
    (await as.get(`/admin/complaints/${id}`).expect(200)).body as {
      status: string;
      updatedAt: string;
      next: { to: string; label: string; note: string }[];
      [k: string]: unknown;
    };

  it('runs a complaint from the app through the desk', async () => {
    const type = await truckType();
    const ama = await customer(`Ama Owusu ${tag}`);
    const kwame = await driver(type, `Kwame Mensah ${tag}`);
    const trip = await tripBetween(ama, kwame, type);

    // The app offers its own role's categories only.
    const cats = (await ama.as.get('/complaints/categories').expect(200)).body as {
      id: string;
    }[];
    expect(cats.map((c) => c.id)).toEqual(expect.arrayContaining(['missing-goods', 'other']));
    expect(cats.map((c) => c.id)).not.toContain('d-other');
    const driverCats = (await kwame.as.get('/complaints/categories').expect(200)).body as {
      id: string;
    }[];
    expect(driverCats.map((c) => c.id)).toContain('d-other');

    // A category of the other app, or someone else's trip, is refused.
    await ama.as
      .post('/complaints')
      .send({ categoryId: 'd-other', description: 'Something went wrong here.' })
      .expect(422, { code: 'UNKNOWN_CATEGORY' });
    await ama.as
      .post('/complaints')
      .send({ categoryId: 'other', description: 'Something went wrong here.', tripId: 'TX-1' })
      .expect(422, { code: 'UNKNOWN_TRIP' });
    await ama.as
      .post('/complaints')
      .send({ categoryId: 'other', description: 'Short' })
      .expect(400);

    const p = photo();
    const created = await ama.as
      .post('/complaints')
      .send({
        categoryId: 'missing-goods',
        description: 'One crate is missing. I sent 12 and received 11.',
        tripId: trip.id,
        photos: [p.info],
      })
      .expect(201);
    const c = created.body as { id: string; reference: string };
    expect(created.body).toMatchObject({
      reference: expect.stringMatching(/^\d{4,}$/),
      categoryId: 'missing-goods',
      categoryLabel: 'Missing goods',
      title: 'One crate is missing',
      tripId: trip.id,
      tripLabel: expect.stringMatching(/^Abossey Okai to Tema, \d{1,2} \w{3}$/),
      status: 'submitted',
      events: [{ status: 'submitted', at: expect.any(String) }],
      photoCount: 1,
      messages: [],
    });
    expect(Number(c.reference)).toBeGreaterThanOrEqual(1001);
    // Not uploaded yet: "uploaded" says so.
    await ama.as
      .post(`/complaints/${c.id}/photos/${p.info.id}/uploaded`)
      .expect(409, { code: 'NOT_UPLOADED' });
    await ama.as
      .post(`/complaints/${c.id}/photos/link`)
      .send({ id: p.info.id, sha256: 'a'.repeat(64) })
      .expect(422, { code: 'PHOTO_CHANGED' });
    await sendPhoto(ama, c.id, p);

    // Only the person who sent it sees it.
    await kwame.as.get(`/complaints/${c.id}`).expect(404);
    const other = await customer('Other Customer');
    await other.as.get(`/complaints/${c.id}`).expect(404);
    expect((await other.as.get('/complaints').expect(200)).body).toEqual([]);

    // The desk: new, nobody has it, urgent (missing goods), about the driver.
    const list = (await viewer.get(`/admin/complaints?status=new&q=${c.reference}`).expect(200))
      .body as { rows: Record<string, unknown>[]; counts: Record<string, number> };
    expect(list.rows).toEqual([
      expect.objectContaining({
        id: c.id,
        reference: c.reference,
        from: { id: ama.userId, name: `Ama Owusu ${tag}`, role: 'customer' },
        about: { id: kwame.userId, name: `Kwame Mensah ${tag}`, role: 'driver' },
        status: 'submitted',
        urgent: true,
        tripId: trip.id,
      }),
    ]);
    expect(list.counts.unassigned).toBeGreaterThanOrEqual(1);
    const byAbout = (
      await viewer.get(`/admin/complaints?status=all&about=${kwame.userId}`).expect(200)
    ).body as { aboutName: string; total: number };
    expect(byAbout).toMatchObject({ aboutName: `Kwame Mensah ${tag}`, total: 1 });

    const seen = await detail(viewer, c.reference);
    expect(seen).toMatchObject({
      id: c.id,
      description: 'One crate is missing. I sent 12 and received 11.',
      evidence: { photos: 1, documents: 0 },
      trip: {
        id: trip.id,
        route: 'Abossey Okai to Tema',
        truck: expect.stringContaining('Test complaints'),
        driver: {
          id: kwame.userId,
          name: `Kwame Mensah ${tag}`,
          plate: kwame.plate,
          blocked: false,
        },
        customer: { id: ama.userId, name: `Ama Owusu ${tag}`, blocked: false },
      },
      earlier: [],
      next: [],
    });
    expect(seen.handlers).toEqual(
      expect.arrayContaining([
        { id: supportId, name: 'Esi Support' },
        { id: ownerId, name: 'Olu Owner' },
      ]),
    );
    expect((await detail(support, c.id)).next).toEqual([
      { to: 'received', label: 'Mark received', note: 'none' },
    ]);

    // Viewers cannot change anything; the refusal is recorded.
    await viewer
      .post(`/admin/complaints/${c.id}/assign`)
      .send({ adminId: supportId })
      .expect(403, { code: 'NOT_ALLOWED' });
    await owner
      .post(`/admin/complaints/${c.id}/assign`)
      .send({ adminId: viewerId })
      .expect(422, { code: 'NOT_A_HANDLER' });

    // Given to Esi: a new complaint becomes Received.
    const assigned = await owner
      .post(`/admin/complaints/${c.id}/assign`)
      .send({ adminId: supportId })
      .expect(200);
    expect(assigned.body).toMatchObject({
      status: 'received',
      assignee: { id: supportId, name: 'Esi Support' },
      events: [{ status: 'submitted' }, { status: 'received', by: 'Olu Owner' }],
    });
    const assignRecord = await ctx.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'complaint.assigned', resourceId: c.id },
    });
    expect(assignRecord).toMatchObject({ staffId: supportId, resourceName: c.reference });

    // A change since the admin looked is refused.
    const before = await detail(support, c.id);
    await support
      .post(`/admin/complaints/${c.id}/status`)
      .send({
        to: 'under_review',
        basedOn: new Date(Date.parse(before.updatedAt) - 1000).toISOString(),
      })
      .expect(409, { code: 'CHANGED_SINCE' });
    // Asking for information needs a note for the person.
    await support
      .post(`/admin/complaints/${c.id}/status`)
      .send({ to: 'awaiting_info', basedOn: before.updatedAt })
      .expect(422, { code: 'NOTE_NEEDED' });
    await support
      .post(`/admin/complaints/${c.id}/status`)
      .send({ to: 'closed', basedOn: before.updatedAt })
      .expect(409, { code: 'WRONG_STATUS', status: 'received' });
    const asked = await support
      .post(`/admin/complaints/${c.id}/status`)
      .send({
        to: 'awaiting_info',
        note: 'Please send a photo of the crates as you received them.',
        basedOn: before.updatedAt,
      })
      .expect(200);
    expect(asked.body).toMatchObject({
      status: 'awaiting_info',
      messages: [
        {
          from: 'staff',
          name: 'Esi Support',
          to: 'person',
          text: 'Please send a photo of the crates as you received them.',
        },
      ],
    });

    // The person sees the request and gets a notification that opens it.
    const mine = (await ama.as.get(`/complaints/${c.id}`).expect(200)).body as Record<
      string,
      unknown
    >;
    expect(mine).toMatchObject({
      status: 'awaiting_info',
      infoRequest: 'Please send a photo of the crates as you received them.',
      events: [
        { status: 'submitted' },
        { status: 'received' },
        {
          status: 'awaiting_info',
          note: 'Please send a photo of the crates as you received them.',
        },
      ],
      messages: [
        { from: 'support', text: 'Please send a photo of the crates as you received them.' },
      ],
    });
    const told = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: ama.userId, kind: 'complaint_update' },
      include: { deliveries: true },
    });
    expect(told).toMatchObject({
      app: 'customer',
      topic: 'essential',
      title: `Update on your request ${c.reference}`,
      link: { pathname: '/help/requests/[id]', params: { id: c.id } },
    });
    expect(told.deliveries.map((d) => d.channel)).toEqual(['push']);

    // Answering moves it back to review, with photos counted.
    const p2 = photo();
    const answered = await ama.as
      .post(`/complaints/${c.id}/messages`)
      .send({ text: '', photos: [p2.info] })
      .expect(201);
    expect(answered.body).toMatchObject({
      status: 'under_review',
      photoCount: 2,
      messages: [{ from: 'support' }, { from: 'me', text: 'Sent a photo', photoCount: 1 }],
    });
    expect(answered.body).not.toHaveProperty('infoRequest');
    await ama.as
      .post(`/complaints/${c.id}/messages`)
      .send({ text: '  ' })
      .expect(422, { code: 'TEXT_NEEDED' });
    await sendPhoto(ama, c.id, p2);

    // Escalated: only staff who may decide escalated complaints can finish it.
    let now = await detail(support, c.id);
    await support
      .post(`/admin/complaints/${c.id}/status`)
      .send({ to: 'escalated', basedOn: now.updatedAt })
      .expect(422, { code: 'NOTE_NEEDED' });
    await support
      .post(`/admin/complaints/${c.id}/status`)
      .send({ to: 'escalated', note: 'Value over GH₵ 2,000.', basedOn: now.updatedAt })
      .expect(200);
    now = await detail(support, c.id);
    expect(now.next).toEqual([]);
    await support
      .post(`/admin/complaints/${c.id}/status`)
      .send({ to: 'resolved', note: 'Refunded.', basedOn: now.updatedAt })
      .expect(403, { code: 'NOT_ALLOWED' });
    expect(
      await ctx.prisma.auditEvent.findFirst({
        where: { action: 'access.denied', actorId: supportId, resourceId: c.id },
      }),
    ).toMatchObject({ security: true, reason: 'Needs complaints.escalated' });
    const ownerView = await detail(owner, c.id);
    expect(ownerView.next.map((s) => s.label)).toEqual([
      'Resolve',
      'Reject',
      'Send back to the team',
    ]);
    const resolved = await owner
      .post(`/admin/complaints/${c.id}/status`)
      .send({ to: 'resolved', note: 'We refunded the crate.', basedOn: ownerView.updatedAt })
      .expect(200);
    expect(resolved.body).toMatchObject({ status: 'resolved' });
    expect(
      await ctx.prisma.auditEvent.findFirst({
        where: { action: 'complaint.resolved', resourceId: c.id },
      }),
    ).toMatchObject({ reason: 'We refunded the crate.', category: 'complaint' });

    // Writing to both sides: each gets a notification; the person sees it, not the driver's part.
    await support
      .post(`/admin/complaints/${c.id}/messages`)
      .send({ to: 'about', text: '   ' })
      .expect(422, { code: 'TEXT_NEEDED' });
    await support
      .post(`/admin/complaints/${c.id}/messages`)
      .send({ to: 'about', text: 'Kwame, what happened to the crate?' })
      .expect(200);
    await support
      .post(`/admin/complaints/${c.id}/messages`)
      .send({ to: 'both', text: 'Thank you both.' })
      .expect(200);
    const after = (await ama.as.get(`/complaints/${c.id}`).expect(200)).body as {
      messages: { from: string; text: string }[];
    };
    expect(after.messages.map((m) => m.text)).toEqual(expect.arrayContaining(['Thank you both.']));
    expect(after.messages.map((m) => m.text)).not.toContain('Kwame, what happened to the crate?');
    const driverTold = await ctx.prisma.notification.findMany({
      where: { userId: kwame.userId, kind: 'complaint_update' },
    });
    expect(driverTold).toHaveLength(2);
    expect(driverTold[0]).toMatchObject({ app: 'driver', title: 'A message from TON X support' });
    expect(driverTold[0].link).toBeNull();

    // Team notes and the level.
    const noted = await support
      .post(`/admin/complaints/${c.id}/notes`)
      .send({ text: 'Called the warehouse.' })
      .expect(200);
    expect(noted.body.notes).toEqual([
      expect.objectContaining({ by: 'Esi Support', text: 'Called the warehouse.' }),
    ]);
    const level = await support
      .put(`/admin/complaints/${c.id}/level`)
      .send({ urgent: false })
      .expect(200);
    expect(level.body).toMatchObject({ urgent: false });

    // Evidence: only with complaints.evidence, and every opening is a security record.
    await noEvidence.post(`/admin/complaints/${c.id}/evidence/open`).expect(403);
    const opened = await support.post(`/admin/complaints/${c.id}/evidence/open`).expect(200);
    expect(opened.body).toMatchObject({
      expiresAt: expect.any(String),
      items: [
        { kind: 'photo', label: 'Photo 1', from: `Ama Owusu ${tag}`, url: expect.any(String) },
        { kind: 'photo', label: 'Photo 2', from: `Ama Owusu ${tag}`, url: expect.any(String) },
      ],
    });
    const left = Date.parse(opened.body.expiresAt as string) - Date.now();
    expect(left).toBeLessThanOrEqual(5 * 60_000);
    expect(
      await ctx.prisma.auditEvent.findFirst({
        where: { action: 'complaint.evidence_viewed', resourceId: c.id, actorId: supportId },
      }),
    ).toMatchObject({ security: true });

    // Flag the truck, then clear it.
    await support
      .post(`/admin/complaints/${c.id}/flag-truck`)
      .send({ reason: ' ' })
      .expect(422, { code: 'REASON_NEEDED' });
    const flagged = await support
      .post(`/admin/complaints/${c.id}/flag-truck`)
      .send({ reason: 'Back door does not lock.' })
      .expect(200);
    expect(flagged.body.truckFlag).toMatchObject({
      plate: kwame.plate,
      reason: 'Back door does not lock.',
      by: 'Esi Support',
      complaintRef: c.reference,
    });
    await support
      .post(`/admin/complaints/${c.id}/flag-truck`)
      .send({ reason: 'Again' })
      .expect(409, { code: 'ALREADY_FLAGGED' });
    await support.delete(`/admin/trucks/${kwame.plate}/flag`).expect(200, { plate: kwame.plate });
    await support.delete(`/admin/trucks/${kwame.plate}/flag`).expect(404);
    expect((await detail(support, c.id)).truckFlag).toBeUndefined();
    expect(await ctx.prisma.vehicleFlag.count({ where: { vehicleId: kwame.vehicleId } })).toBe(1);

    // The person closes it; nothing more can be sent.
    const closed = await ama.as.post(`/complaints/${c.id}/close`).expect(200);
    expect(closed.body).toMatchObject({ status: 'closed' });
    await ama.as
      .post(`/complaints/${c.id}/messages`)
      .send({ text: 'One more thing' })
      .expect(409, { code: 'CLOSED' });
    await support
      .post(`/admin/complaints/${c.id}/messages`)
      .send({ to: 'person', text: 'Hello?' })
      .expect(409, { code: 'FINISHED' });
  });

  it('shows repeat issues and earlier complaints about the same person', async () => {
    const type = await truckType();
    const d = await driver(type, `Repeat Driver ${tag}`);
    for (const name of ['Yaa', 'Kofi']) {
      const c = await customer(`${name} ${tag}`);
      const t = await tripBetween(c, d, type);
      await c.as
        .post('/complaints')
        .send({
          categoryId: 'driver-conduct',
          description: 'He shouted at me at the gate.',
          tripId: t.id,
        })
        .expect(201);
    }
    const repeat = (await viewer.get('/admin/complaints/repeat').expect(200)).body as {
      people: Record<string, unknown>[];
      categories: { label: string; count: number }[];
    };
    expect(repeat.people).toEqual(
      expect.arrayContaining([
        {
          id: d.userId,
          name: `Repeat Driver ${tag}`,
          role: 'driver',
          total: 2,
          open: 2,
          topCategory: 'Driver conduct',
          lastAt: expect.any(String),
          blocked: false,
        },
      ]),
    );
    expect(
      repeat.categories.find((x) => x.label === 'Driver conduct')!.count,
    ).toBeGreaterThanOrEqual(2);
    const list = (await viewer.get(`/admin/complaints?about=${d.userId}`).expect(200)).body as {
      rows: { id: string }[];
    };
    const one = await detail(viewer, list.rows[0].id);
    expect(one.earlier).toEqual([expect.objectContaining({ id: list.rows[1].id })]);
  });

  it('lets admins add and change categories; "Something else" stays', async () => {
    const label = `Test category ${tag}`;
    await support
      .post('/admin/complaint-categories')
      .send({ role: 'customer', label, urgent: true })
      .expect(403);
    const added = (
      await owner
        .post('/admin/complaint-categories')
        .send({ role: 'customer', label, urgent: true })
        .expect(200)
    ).body as { id: string; label: string; role: string; urgent: boolean; hidden: boolean }[];
    const mine = added.find((c) => c.label === label)!;
    expect(mine).toMatchObject({ role: 'customer', urgent: true, hidden: false, recent: 0 });
    // Offered before "Something else".
    const offered = (
      await (await customer('Cat Customer')).as.get('/complaints/categories').expect(200)
    ).body as { id: string }[];
    const ids = offered.map((c) => c.id);
    expect(ids.indexOf(mine.id)).toBeLessThan(ids.indexOf('other'));
    expect(ids.at(-1)).toBe('other');
    await owner
      .post('/admin/complaint-categories')
      .send({ role: 'customer', label: label.toUpperCase(), urgent: false })
      .expect(409, { code: 'NAME_TAKEN' });
    await owner
      .post('/admin/complaint-categories')
      .send({ role: 'customer', label: '  ', urgent: false })
      .expect(422, { code: 'LABEL_NEEDED' });
    await owner
      .patch('/admin/complaint-categories/other')
      .send({ hidden: true })
      .expect(409, { code: 'KEEP_OTHER' });
    await owner
      .patch('/admin/complaint-categories/d-other')
      .send({ hidden: true })
      .expect(409, { code: 'KEEP_OTHER' });
    const changed = (
      await owner.patch(`/admin/complaint-categories/${mine.id}`).send({ hidden: true }).expect(200)
    ).body as { id: string; hidden: boolean }[];
    expect(changed.find((c) => c.id === mine.id)).toMatchObject({ hidden: true });
    const now = (
      await (await customer('Cat Customer 2')).as.get('/complaints/categories').expect(200)
    ).body as { id: string }[];
    expect(now.map((c) => c.id)).not.toContain(mine.id);
    expect(
      await ctx.prisma.auditEvent.findFirst({
        where: { action: 'complaint_category.changed', resourceId: mine.id },
      }),
    ).toMatchObject({ category: 'administration' });
  });

  it('moderates a reported review and stops showing it once hidden', async () => {
    const type = await truckType();
    const reviewer = await customer(`Efua Mensah ${tag}`);
    const d = await driver(type, `Reviewed Driver ${tag}`);
    const trip = await tripBetween(reviewer, d, type);
    const rating = await ctx.prisma.rating.create({
      data: {
        bookingId: trip.bookingId,
        direction: 'customer_to_driver',
        reviewerId: reviewer.userId,
        revieweeId: d.userId,
        stars: 1,
        tags: [],
        comment: 'He is a thief, never use him.',
        review: 'published',
      },
    });
    // Another customer of the same driver sees the review on the driver page.
    const other = await customer(`Kojo ${tag}`);
    const theirTrip = await tripBetween(other, d, type);
    const shown = (await other.as.get(`/trips/${theirTrip.id}`).expect(200)).body as {
      driver: { review?: Record<string, string> };
    };
    expect(shown.driver.review).toEqual({
      id: rating.id,
      text: 'He is a thief, never use him.',
      by: 'Efua',
      month: expect.any(String),
    });

    await reviewer.as
      .post(`/reviews/${rating.id}/reports`)
      .send({ reason: 'false' })
      .expect(422, { code: 'OWN_REVIEW' });
    await other.as.post(`/reviews/${rating.id}/reports`).send({ reason: 'false' }).expect(200, {
      ok: true,
    });
    await other.as
      .post(`/reviews/${rating.id}/reports`)
      .send({ reason: 'threats' })
      .expect(409, { code: 'ALREADY_REPORTED' });
    await d.as.post(`/reviews/${rating.id}/reports`).send({ reason: 'threats' }).expect(200);

    const toCheck = (await viewer.get('/admin/reviews?state=to_check').expect(200)).body as {
      id: string;
    }[];
    expect(toCheck).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: rating.id,
          stars: 1,
          state: 'published',
          by: { id: reviewer.userId, name: `Efua Mensah ${tag}`, role: 'customer' },
          about: { id: d.userId, name: `Reviewed Driver ${tag}`, role: 'driver' },
          tripId: trip.id,
          openReports: 2,
          reports: [
            { reason: 'Not true', byRole: 'customer', at: expect.any(String) },
            { reason: 'Threats or harassment', byRole: 'driver', at: expect.any(String) },
          ],
        }),
      ]),
    );

    await viewer
      .post(`/admin/reviews/${rating.id}/decision`)
      .send({ decision: 'hide' })
      .expect(403);
    await support
      .post(`/admin/reviews/${rating.id}/decision`)
      .send({ decision: 'hide' })
      .expect(422, { code: 'REASON_NEEDED' });
    await support
      .post(`/admin/reviews/${rating.id}/decision`)
      .send({ decision: 'hide', reason: 'other' })
      .expect(422, { code: 'NOTE_NEEDED' });
    const hidden = await support
      .post(`/admin/reviews/${rating.id}/decision`)
      .send({ decision: 'hide', reason: 'threats', note: 'Calls him a thief.' })
      .expect(200);
    expect(hidden.body).toMatchObject({
      state: 'hidden',
      openReports: 0,
      history: [
        { action: 'reported', reason: 'Not true' },
        { action: 'reported', reason: 'Threats or harassment' },
        {
          action: 'hidden',
          by: 'Esi Support',
          reason: 'Threats or harassment: Calls him a thief.',
        },
      ],
    });
    await support
      .post(`/admin/reviews/${rating.id}/decision`)
      .send({ decision: 'hide', reason: 'spam' })
      .expect(409, { code: 'ALREADY_DECIDED', state: 'hidden' });
    expect(
      await ctx.prisma.auditEvent.findFirst({
        where: { action: 'review.hidden', resourceId: rating.id },
      }),
    ).toMatchObject({
      resourceName: `Efua's 1-star review of Reviewed Driver ${tag}`,
      reason: 'Threats or harassment: Calls him a thief.',
    });

    // No longer shown, nor reportable; still in "Hidden".
    const after = (await other.as.get(`/trips/${theirTrip.id}`).expect(200)).body as {
      driver: { review?: unknown };
    };
    expect(after.driver.review).toBeUndefined();
    await d.as.post(`/reviews/${rating.id}/reports`).send({ reason: 'spam' }).expect(404);
    const hiddenList = (await viewer.get('/admin/reviews?state=hidden').expect(200)).body as {
      id: string;
    }[];
    expect(hiddenList.map((r) => r.id)).toContain(rating.id);
    const notToCheck = (await viewer.get('/admin/reviews?state=to_check').expect(200)).body as {
      id: string;
    }[];
    expect(notToCheck.map((r) => r.id)).not.toContain(rating.id);

    // Showing it again needs a note.
    await support
      .post(`/admin/reviews/${rating.id}/decision`)
      .send({ decision: 'show' })
      .expect(422, { code: 'NOTE_NEEDED' });
  });

  it('blocks after a trip: dispatch skips the driver, staff cannot assign, chat closes', async () => {
    const type = await truckType();
    const ama = await customer(`Blocking Customer ${tag}`);
    const near = await driver(type, `Blocked Driver ${tag}`);
    const far = await driver(type, `Other Driver ${tag}`);
    await tripBetween(ama, near, type);

    // Only after a trip together, and never yourself.
    await ama.as
      .post('/blocks')
      .send({ userId: far.userId })
      .expect(422, { code: 'NO_TRIP_TOGETHER' });
    await ama.as
      .post('/blocks')
      .send({ userId: ama.userId })
      .expect(422, { code: 'CANNOT_BLOCK_SELF' });
    await ama.as.post('/blocks').send({ userId: near.userId }).expect(200, { ok: true });
    await ama.as.post('/blocks').send({ userId: near.userId }).expect(200, { ok: true });
    expect((await ama.as.get('/blocks').expect(200)).body).toEqual([
      { id: near.userId, name: `Blocked Driver ${tag}`, at: expect.any(String) },
    ]);
    expect(
      await ctx.prisma.auditEvent.count({
        where: { action: 'user_block.added', actorId: ama.userId },
      }),
    ).toBe(1);

    // Both online; the blocked driver is nearer, but the load goes to the other one.
    await near.as
      .post('/drivers/me/online')
      .send({ position: point(north(0.5), 5) })
      .expect(200);
    await far.as
      .post('/drivers/me/online')
      .send({ position: point(north(2), 5) })
      .expect(200);
    const q = (
      await ama.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 }).expect(200)
    ).body as { quoteId: string; prices: Record<string, { total: number }> };
    const booked = await ama.as
      .post('/bookings')
      .set('Idempotency-Key', key())
      .send({
        quoteId: q.quoteId,
        truckTypeId: type,
        pickup: place('Abossey Okai', ABOSSEY),
        dropoff: place('Community 1', COMMUNITY_1),
        stops: [],
        goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
        when: { mode: 'now' },
        quotedTotal: q.prices[type].total,
      })
      .expect(201);
    const bookingId = booked.body.bookingId as string;
    const nearOffer = await near.as.get('/drivers/me/offer').expect(200);
    expect(nearOffer.text ? nearOffer.body : null).toBeNull();
    const farOffer = await far.as.get('/drivers/me/offer').expect(200);
    expect(farOffer.body).toMatchObject({ id: expect.any(String) });

    // Staff cannot give the blocked driver this customer's load.
    await owner
      .post(`/admin/bookings/${bookingId}/assign`)
      .send({ driverId: near.userId })
      .expect(409, { code: 'BLOCKED' });
    await far.as.post(`/offers/${farOffer.body.id as string}/skip`).expect((r) => {
      expect([200, 201, 204]).toContain(r.status);
    });
    await near.as
      .post('/drivers/me/offline')
      .send({})
      .expect((r) => {
        expect(r.status).toBeLessThan(300);
      });

    // A trip already under way is not cancelled, but chat between them is closed.
    const ongoing = await tripBetween(ama, near, type, 'accepted');
    await ama.as
      .post(`/trips/${ongoing.id}/messages`)
      .send({ text: 'Where are you?' })
      .expect(409, { code: 'CHAT_CLOSED' });
    await near.as
      .post('/drivers/me/trip/messages')
      .send({ text: 'On my way' })
      .expect(409, { code: 'CHAT_CLOSED' });

    // Unblocked: chat works again; the record is kept.
    await ama.as.delete(`/blocks/${near.userId}`).expect(200, { ok: true });
    expect((await ama.as.get('/blocks').expect(200)).body).toEqual([]);
    await ama.as.post(`/trips/${ongoing.id}/messages`).send({ text: 'Where are you?' }).expect(201);
    expect(await ctx.prisma.userBlock.count({ where: { blockerId: ama.userId } })).toBe(1);

    // A driver can block a customer too (shown by first name).
    await near.as.post('/blocks').send({ userId: ama.userId }).expect(200);
    expect((await near.as.get('/blocks').expect(200)).body).toEqual([
      { id: ama.userId, name: 'Blocking', at: expect.any(String) },
    ]);
  });
  it('takes a driver’s complaint from the driver app through the desk and back', async () => {
    const type = await truckType();
    const yaw = await driver(type, `Yaw Driver ${tag}`);
    const efua = await customer(`Efua Customer ${tag}`);
    const trip = await tripBetween(efua, yaw, type);

    // The driver app offers the driver categories only.
    const cats = (await yaw.as.get('/complaints/categories').expect(200)).body as {
      id: string;
    }[];
    expect(cats.map((c) => c.id)).toEqual(expect.arrayContaining(['d-payment', 'd-other']));
    expect(cats.map((c) => c.id)).not.toContain('missing-goods');
    await yaw.as
      .post('/complaints')
      .send({ categoryId: 'other', description: 'The customer did not pay me.' })
      .expect(422, { code: 'UNKNOWN_CATEGORY' });

    const p = photo();
    const created = await yaw.as
      .post('/complaints')
      .send({
        categoryId: 'd-payment',
        description: 'Short payment. The customer paid GH₵ 50 less than the fare.',
        tripId: trip.id,
        photos: [p.info],
      })
      .expect(201);
    const c = created.body as { id: string; reference: string };
    expect(created.body).toMatchObject({
      categoryId: 'd-payment',
      title: 'Short payment',
      tripId: trip.id,
      status: 'submitted',
      photoCount: 1,
    });
    await sendPhoto(yaw, c.id, p);

    // Their list has it; the customer (and their app) cannot open it.
    const mine = (await yaw.as.get('/complaints').expect(200)).body as { id: string }[];
    expect(mine.map((x) => x.id)).toEqual([c.id]);
    await efua.as.get(`/complaints/${c.id}`).expect(404);

    // The desk sees it from the driver, about the customer.
    const seen = await detail(support, c.reference);
    expect(seen).toMatchObject({
      id: c.id,
      from: { id: yaw.userId, role: 'driver' },
      about: { id: efua.userId, role: 'customer' },
    });
    await owner.post(`/admin/complaints/${c.id}/assign`).send({ adminId: supportId }).expect(200);
    await support
      .post(`/admin/complaints/${c.id}/messages`)
      .send({ to: 'person', text: 'Thank you, Yaw. We are calling the customer.' })
      .expect(200);

    // The driver reads the answer and writes back with another photo.
    const p2 = photo();
    const answered = (
      await yaw.as
        .post(`/complaints/${c.id}/messages`)
        .send({ text: 'Here is the receipt.', photos: [p2.info] })
        .expect(201)
    ).body as { messages: { from: string; text: string }[]; photoCount: number };
    expect(answered.messages).toEqual([
      expect.objectContaining({
        from: 'support',
        text: 'Thank you, Yaw. We are calling the customer.',
      }),
      expect.objectContaining({ from: 'me', text: 'Here is the receipt.' }),
    ]);
    expect(answered.photoCount).toBe(2);
    await sendPhoto(yaw, c.id, p2);

    // The notification opens this complaint in the driver app (list and push).
    const told = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: yaw.userId, app: 'driver', kind: 'complaint_update' },
    });
    expect(told.link).toEqual({ pathname: '/support/complaints/[id]', params: { id: c.id } });
    const list = (await yaw.as.get('/drivers/me/notifications').expect(200)).body as {
      id: string;
      link: string | null;
      params?: Record<string, string>;
    }[];
    expect(list.find((n) => n.id === told.id)).toMatchObject({
      link: '/support/complaints/[id]',
      params: { id: c.id },
    });

    // The driver closes it.
    await yaw.as.post(`/complaints/${c.id}/close`).expect(200);
    expect((await yaw.as.get(`/complaints/${c.id}`).expect(200)).body).toMatchObject({
      status: 'closed',
    });
  });

  it('withdraws an offer already on the driver’s phone when either of them blocks', async () => {
    const type = await truckType();
    const kofi = await customer(`Offer Customer ${tag}`);
    const near = await driver(type, `Near Driver ${tag}`);
    const far = await driver(type, `Far Driver ${tag}`);
    await tripBetween(kofi, near, type);
    const book = async (who: SignedInUser) => {
      const q = (
        await who.as.post('/quotes').send({ pickup: ABOSSEY, dropoff: COMMUNITY_1 }).expect(200)
      ).body as { quoteId: string; prices: Record<string, { total: number }> };
      const res = await who.as
        .post('/bookings')
        .set('Idempotency-Key', key())
        .send({
          quoteId: q.quoteId,
          truckTypeId: type,
          pickup: place('Abossey Okai', ABOSSEY),
          dropoff: place('Community 1', COMMUNITY_1),
          stops: [],
          goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
          when: { mode: 'now' },
          quotedTotal: q.prices[type].total,
        })
        .expect(201);
      return res.body.bookingId as string;
    };
    const offerOf = async (d: SignedInUser) => {
      const r = await d.as.get('/drivers/me/offer').expect(200);
      return r.text ? (r.body as { id: string }) : null;
    };
    await near.as
      .post('/drivers/me/online')
      .send({ position: point(north(0.5), 5) })
      .expect(200);
    await far.as
      .post('/drivers/me/online')
      .send({ position: point(north(2), 5) })
      .expect(200);

    // The nearer driver has the offer on their phone when the customer blocks them.
    await book(kofi);
    // Dispatch may retry a step a few seconds later on a busy database: wait for offers made.
    const held = await eventually(() => offerOf(near));
    expect(held).toMatchObject({ id: expect.any(String) });
    expect(await offerOf(far)).toBeNull();
    await kofi.as.post('/blocks').send({ userId: near.userId }).expect(200, { ok: true });

    // Withdrawn at once, its push not sent if it was still waiting; the next driver is asked.
    const heldRow = await ctx.prisma.bookingOffer.findUniqueOrThrow({ where: { id: held!.id } });
    expect(heldRow).toMatchObject({ status: 'withdrawn', answeredAt: expect.any(Date) });
    const bookingId = heldRow.bookingId;
    expect(await offerOf(near)).toBeNull();
    const push = await ctx.prisma.notification.findFirstOrThrow({
      where: { userId: near.userId, dedupeKey: `offer:${held!.id}` },
    });
    expect(push.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
    const next = await eventually(() => offerOf(far));
    expect(next).toMatchObject({ id: expect.any(String) });
    expect(
      await ctx.prisma.driverPresence.findUniqueOrThrow({ where: { driverId: near.userId } }),
    ).toMatchObject({ offerId: null, online: true });
    // The old offer cannot be taken; the driver is told only that it ended.
    await near.as.post(`/offers/${held!.id}/accept`).expect(409, { code: 'OFFER_ENDED' });

    // The other driver skips: nobody else is free, and the blocked driver is never asked again.
    await far.as.post(`/offers/${next!.id}/skip`).expect((r) => {
      expect(r.status).toBeLessThan(300);
    });
    expect(await offerOf(near)).toBeNull();
    expect(
      await ctx.prisma.bookingOffer.count({ where: { bookingId, driverId: near.userId } }),
    ).toBe(1);
    expect(
      await ctx.prisma.notification.count({
        where: { userId: near.userId, kind: 'new_load', createdAt: { gt: push.createdAt } },
      }),
    ).toBe(0);

    // A driver blocking a customer withdraws their offer the same way.
    const abena = await customer(`Second Customer ${tag}`);
    await tripBetween(abena, near, type);
    await book(abena);
    const second = await eventually(() => offerOf(near));
    expect(second).toMatchObject({ id: expect.any(String) });
    await near.as.post('/blocks').send({ userId: abena.userId }).expect(200, { ok: true });
    expect(
      await ctx.prisma.bookingOffer.findUniqueOrThrow({ where: { id: second!.id } }),
    ).toMatchObject({ status: 'withdrawn' });
    expect(await offerOf(near)).toBeNull();
    expect(await eventually(() => offerOf(far))).toMatchObject({ id: expect.any(String) });

    // A trip they already share keeps going (D-030): only offers are withdrawn.
    const yaa = await customer(`Running Customer ${tag}`);
    await tripBetween(yaa, near, type);
    const running = await tripBetween(yaa, near, type, 'accepted');
    await yaa.as.post('/blocks').send({ userId: near.userId }).expect(200, { ok: true });
    expect(
      await ctx.prisma.booking.findUniqueOrThrow({ where: { id: running.bookingId } }),
    ).toMatchObject({ status: 'accepted', driverId: near.userId });
  });
});
