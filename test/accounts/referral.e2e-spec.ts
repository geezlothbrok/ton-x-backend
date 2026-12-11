import { randomBytes } from 'node:crypto';
import { createTestApp } from '../setup/app.js';
import { phoneSignIn, type SignedInUser } from '../setup/clients.js';
import { truckTypeId, uniquePlate } from '../setup/drivers.js';

let ipCount = 0;
const nextIp = () => `10.41.${Math.floor(ipCount / 200)}.${(ipCount++ % 200) + 1}`;
const tag = () => randomBytes(4).toString('hex');

interface Referral {
  code: string;
  reward: number | null;
  joined: number;
  delivered: number;
}

/** "Invite friends" (CInvite): one code per customer, credited once, never your own. */
describe('invite codes (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let typeId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    typeId = await truckTypeId(ctx);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const customer = () => phoneSignIn(ctx, nextIp(), 'customer');
  const referral = async (c: SignedInUser) =>
    (await c.as.get('/customers/me/referral').expect(200)).body as Referral;
  const join = (c: SignedInUser, inviteCode: string, fullName = 'Kwesi Mensah') =>
    c.as.post('/customers/me/profile').send({ fullName, inviteCode });

  /** A booking of `c`'s, saved straight to the database; `delivered` gives it a driver. */
  async function booking(c: SignedInUser, delivered = false) {
    let driver: { driverId: string; vehicleId: string } | undefined;
    if (delivered) {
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
          cargoTypes: ['general'],
        },
      });
      await ctx.prisma.driverProfile.update({
        where: { userId: d.userId },
        data: {
          fullName: 'Kofi Invite',
          approval: 'approved',
          submittedAt: new Date(),
          approvedAt: new Date(),
          vehicleId: v.id,
        },
      });
      driver = { driverId: d.userId, vehicleId: v.id };
    }
    const now = new Date();
    return ctx.prisma.booking.create({
      data: {
        customerId: c.userId,
        truckTypeId: typeId,
        status: delivered ? 'delivered' : 'no_driver_found',
        goodsKind: 'furniture',
        weight: 'under_1t',
        helpers: 0,
        distanceM: 5_000,
        durationS: 900,
        estimate: true,
        baseFareP: 10_000,
        distanceFareP: 5_000,
        helpersFareP: 0,
        subtotalP: 15_000,
        totalP: 15_000,
        feeBasisPoints: 1500,
        idempotencyKey: `k_${tag()}${tag()}`,
        requestHash: 'test',
        ...(driver && {
          ...driver,
          acceptedAt: now,
          pinEnc: Buffer.from('test'),
          arrivedPickupAt: now,
          loadedAt: now,
          arrivedDropoffAt: now,
          deliveredAt: now,
          receivedBy: 'Receiver',
          signature: 'M1 1 L2 2',
        }),
      },
    });
  }

  it('gives each customer one code that never changes, and no reward', async () => {
    const ama = await customer();
    const first = await referral(ama);
    expect(first).toEqual({
      code: expect.stringMatching(/^[2-9A-HJKMNP-Z]{8}$/),
      reward: null,
      joined: 0,
      delivered: 0,
    });
    expect((await referral(ama)).code).toBe(first.code);
    const stored = await ctx.prisma.customerProfile.findUniqueOrThrow({
      where: { userId: ama.userId },
    });
    expect(stored.inviteCode).toBe(first.code);
    // Two first visits at once still give one code.
    const kofi = await customer();
    const [a, b] = await Promise.all([referral(kofi), referral(kofi)]);
    expect(a.code).toBe(b.code);
    expect(a.code).not.toBe(first.code);
  });

  it('refuses a customer’s own code and codes nobody has; nothing is saved', async () => {
    const ama = await customer();
    const { code } = await referral(ama);
    const own = await join(ama, code, 'Ama Owusu').expect(422);
    expect(own.body).toMatchObject({ code: 'OWN_INVITE_CODE', field: 'inviteCode' });
    const unknown = await join(ama, 'ZZZZ2222', 'Ama Owusu').expect(422);
    expect(unknown.body).toMatchObject({ code: 'INVITE_CODE_UNKNOWN', field: 'inviteCode' });
    await join(ama, 'not a code', 'Ama Owusu').expect(422);
    // The profile change went with the refused code.
    const me = await ama.as.get('/customers/me').expect(200);
    expect(me.body.fullName).toBeUndefined();
    expect(await ctx.prisma.referral.count({ where: { inviteeId: ama.userId } })).toBe(0);
    // Without a code (or an empty one) the profile saves as before.
    await join(ama, '  ', 'Ama Owusu').expect(200);
  });

  it('credits a code once: the same code again is fine, another is refused', async () => {
    const ama = await customer();
    const yaw = await customer();
    const { code } = await referral(ama);
    const other = (await referral(yaw)).code;
    const kwesi = await customer();
    const typed = `${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`;
    const res = await join(kwesi, typed).expect(200);
    expect(res.body).toMatchObject({ id: kwesi.userId, fullName: 'Kwesi Mensah' });
    await join(kwesi, code).expect(200);
    const again = await join(kwesi, other).expect(409);
    expect(again.body.code).toBe('INVITE_ALREADY_USED');
    const rows = await ctx.prisma.referral.findMany({ where: { inviteeId: kwesi.userId } });
    expect(rows).toEqual([expect.objectContaining({ inviterId: ama.userId, code })]);
    expect((await referral(yaw)).joined).toBe(0);

    const audit = await ctx.prisma.auditEvent.findMany({
      where: { actorId: kwesi.userId, action: 'customer.joined_with_invite' },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ resourceId: ama.userId });

    // The same code sent twice at the same moment is credited once.
    const efua = await customer();
    const both = await Promise.all([join(efua, code), join(efua, code)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(await ctx.prisma.referral.count({ where: { inviteeId: efua.userId } })).toBe(1);
  });

  it('takes a code only before the first booking', async () => {
    const ama = await customer();
    const { code } = await referral(ama);
    const late = await customer();
    await booking(late);
    const res = await join(late, code).expect(409);
    expect(res.body.code).toBe('INVITE_TOO_LATE');
    expect((await referral(ama)).joined).toBe(0);
  });

  it('counts people who joined, and those whose goods were delivered', async () => {
    const ama = await customer();
    const { code } = await referral(ama);
    const friends = [await customer(), await customer(), await customer()];
    for (const f of friends) await join(f, code).expect(200);
    expect(await referral(ama)).toMatchObject({ joined: 3, delivered: 0 });
    await booking(friends[0], true);
    await booking(friends[0], true);
    await booking(friends[1]);
    expect(await referral(ama)).toMatchObject({ code, joined: 3, delivered: 1 });
  });

  it('limits how many codes a person can type, so codes cannot be guessed', async () => {
    const guesser = await customer();
    for (let i = 0; i < 10; i++) await join(guesser, `ZZZZ${2222 + i}`).expect(422);
    const res = await join(guesser, 'ZZZZ3333').expect(429);
    expect(res.body.code).toBe('TOO_MANY_REQUESTS');
  });
});
