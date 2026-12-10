import { createHash } from 'node:crypto';
import { RateLimitService } from '../../src/rate-limit/rate-limit.service.js';
import { createTestApp } from '../setup/app.js';
import { phoneSignIn } from '../setup/clients.js';
import {
  fakeJpeg,
  fakePng,
  registeredDriver,
  registrationForm,
  sendPhotos,
  uniquePlate,
} from '../setup/drivers.js';

const IP = '10.4.5.1';

/** Driver registration in the driver app (step 5, D-045). */
describe('driver registration (e2e)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('lists the 15 designed truck types in order, without signing in', async () => {
    const anon = (await phoneSignIn(ctx, IP, 'driver')).as;
    const res = await anon.get('/trucks/types').expect(200);
    // Other test files add their own "Test …" types while this runs; they sort first.
    const types = (res.body as { name: string; image: string; maxTonnes?: number }[]).filter(
      (t) => !t.name.startsWith('Test '),
    );
    expect(types).toHaveLength(15);
    expect(types[0]).toMatchObject({
      name: 'Abossey Okai Macho',
      image: 'light-abossey-okai-macho',
      maxTonnes: 1.5,
    });
    expect(types.find((t) => t.name === 'Tipper truck')).not.toHaveProperty('maxTonnes');
    expect(types[0]).not.toHaveProperty('licenceClass');
  });

  describe('sending photos', () => {
    it('stores the exact photo privately and answers with its fingerprint', async () => {
      const me = await phoneSignIn(ctx, IP, 'driver');
      const photo = fakeJpeg();
      const res = await me.as
        .put('/drivers/me/documents/licence')
        .set('Content-Type', 'image/jpeg')
        .send(photo)
        .expect(200);
      const sha256 = createHash('sha256').update(photo).digest('hex');
      expect(res.body).toEqual({ document: 'licence', state: 'sent', sizeBytes: 4096, sha256 });
      const file = await ctx.prisma.driverFile.findFirstOrThrow({ where: { driverId: me.userId } });
      expect(file.storageKey).toMatch(new RegExp(`^drivers/${me.userId}/licence/.+\\.jpg$`));
      expect(Buffer.from(await ctx.storage.read(file.storageKey))).toEqual(photo);
    });

    it('replaces the last photo of a paper and deletes the old one', async () => {
      const me = await phoneSignIn(ctx, IP, 'driver');
      await sendPhotos(me, ['selfie']);
      const first = await ctx.prisma.driverFile.findFirstOrThrow({
        where: { driverId: me.userId },
      });
      await me.as
        .put('/drivers/me/documents/selfie')
        .set('Content-Type', 'image/png')
        .send(fakePng())
        .expect(200);
      const files = await ctx.prisma.driverFile.findMany({ where: { driverId: me.userId } });
      expect(files).toHaveLength(1);
      expect(files[0].contentType).toBe('image/png');
      await expect(ctx.storage.read(first.storageKey)).rejects.toThrow();
    });

    it('checks the bytes, not the name or claimed type', async () => {
      const me = await phoneSignIn(ctx, IP, 'driver');
      const put = () => me.as.put('/drivers/me/documents/licence');
      await put().set('Content-Type', 'application/pdf').send(Buffer.from('%PDF-1.7')).expect(415);
      const pdf = Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.alloc(4000)]);
      const res = await put().set('Content-Type', 'image/jpeg').send(pdf).expect(422);
      expect(res.body).toEqual({ code: 'NOT_A_PHOTO' });
      // A PNG sent as JPEG is refused too.
      await put().set('Content-Type', 'image/jpeg').send(fakePng()).expect(422);
      // Too small to be a readable photo.
      await put().set('Content-Type', 'image/jpeg').send(fakeJpeg(200)).expect(422);
      expect(await ctx.prisma.driverFile.count({ where: { driverId: me.userId } })).toBe(0);
    });

    it('refuses a photo over 10 MB', async () => {
      const me = await phoneSignIn(ctx, IP, 'driver');
      const res = await me.as
        .put('/drivers/me/documents/insurance')
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg(10 * 1024 * 1024 + 1))
        .expect(413);
      expect(res.body).toMatchObject({ code: 'PHOTO_TOO_LARGE' });
    });

    it('limits photos to 60 an hour per driver, before reading them', async () => {
      const me = await phoneSignIn(ctx, IP, 'driver');
      const limits = ctx.app.get(RateLimitService);
      for (let i = 0; i < 60; i++) await limits.hit(`upload:driver:${me.userId}`, 60, 3600);
      const res = await me.as
        .put('/drivers/me/documents/selfie')
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg())
        .expect(429);
      expect(res.body).toMatchObject({ code: 'TOO_MANY_UPLOADS' });
    });

    it('refuses an unknown paper and callers who are not drivers', async () => {
      const me = await phoneSignIn(ctx, IP, 'driver');
      await me.as
        .put('/drivers/me/documents/passport')
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg())
        .expect(400);
      const customer = await phoneSignIn(ctx, IP, 'customer');
      await customer.as
        .put('/drivers/me/documents/licence')
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg())
        .expect(401);
    });
  });

  describe('send for approval', () => {
    it('needs all ten photos first, and says which are missing', async () => {
      const me = await phoneSignIn(ctx, IP, 'driver');
      await sendPhotos(me, ['ghana-card-front', 'selfie']);
      const res = await me.as
        .post('/drivers/me/registration')
        .send(await registrationForm(ctx))
        .expect(422);
      expect(res.body.code).toBe('PAPERS_MISSING');
      expect(res.body.documents).toHaveLength(8);
      expect(res.body.documents).toContain('truck-back');
    });

    it('checks the form the same way the app does', async () => {
      const me = await phoneSignIn(ctx, IP, 'driver');
      const form = await registrationForm(ctx);
      const tooYoung = new Date();
      tooYoung.setUTCFullYear(tooYoung.getUTCFullYear() - 18);
      tooYoung.setUTCDate(tooYoung.getUTCDate() + 1);
      const young = await me.as
        .post('/drivers/me/registration')
        .send({
          ...form,
          personal: { ...form.personal, dateOfBirth: tooYoung.toISOString().slice(0, 10) },
        })
        .expect(400);
      expect(young.body.fields).toEqual([
        { path: 'personal.dateOfBirth', message: 'You must be at least 18 to drive with us.' },
      ]);

      const further = await me.as
        .post('/drivers/me/registration')
        .send({
          ...form,
          journeys: { ...form.journeys, driver: { ...form.journeys.driver, maxDistanceKm: 600 } },
        })
        .expect(400);
      expect(further.body.fields).toEqual([
        {
          path: 'journeys.driver.maxDistanceKm',
          message: 'This is further than your truck can go',
        },
      ]);

      const plate = await me.as
        .post('/drivers/me/registration')
        .send({ ...form, truck: { ...form.truck, plate: 'ABC' } })
        .expect(400);
      expect(plate.body.fields).toEqual([expect.objectContaining({ path: 'truck.plate' })]);

      const owner = await me.as
        .post('/drivers/me/registration')
        .send({ ...form, truck: { ...form.truck, owner: 'other' } })
        .expect(400);
      expect(owner.body.fields).toEqual([expect.objectContaining({ path: 'truck.ownerName' })]);
    });

    it('needs the three policies and a truck type the app shows', async () => {
      const me = await phoneSignIn(ctx, IP, 'driver');
      await sendPhotos(me);
      const form = await registrationForm(ctx);
      const policies = await me.as
        .post('/drivers/me/registration')
        .send({ ...form, agreed: ['safety@1.0'] })
        .expect(422);
      expect(policies.body).toEqual({
        code: 'AGREEMENT_NEEDED',
        policies: ['conduct', 'prohibited-cargo'],
      });
      const hidden = await ctx.prisma.truckType.create({
        data: {
          name: 'Test Hidden',
          nameKey: 'test hidden',
          category: 'cargo',
          canCarry: 'x',
          goodFor: '',
        },
      });
      await me.as
        .post('/drivers/me/registration')
        .send({ ...form, truckTypeId: hidden.id })
        .expect(422, { code: 'UNKNOWN_TRUCK_TYPE' });
    });

    it('saves the driver, the truck, the journeys, the papers and the agreements', async () => {
      const { driver, form } = await registeredDriver(ctx, IP);
      const p = await ctx.prisma.driverProfile.findUniqueOrThrow({
        where: { userId: driver.userId },
        include: {
          vehicle: { include: { truckType: true } },
          journeys: true,
          papers: true,
          files: true,
        },
      });
      expect(p).toMatchObject({
        fullName: 'Kofi Boateng',
        city: 'Accra',
        approval: 'pending',
        longTrips: true,
      });
      expect(p.submittedAt).toBeInstanceOf(Date);
      expect(p.vehicle).toMatchObject({
        plate: form.truck.plate.replace(/\s+/g, '').replace(/^([A-Z]+)(\d+)-(\d+)$/, '$1 $2-$3'),
        maxLoadKg: 1200,
        owner: 'driver',
        maxDistanceKm: 300,
        cargoTypes: ['general', 'building'],
      });
      expect(p.vehicle!.truckType.name).toBe('Kia Bongo');
      expect(p.journeys).toMatchObject({
        maxDistanceKm: 100,
        maxHours: 8,
        regions: ['Greater Accra', 'Eastern'],
      });
      expect(p.papers).toHaveLength(6);
      expect(p.papers.find((x) => x.paper === 'roadworthy')!.endsOn).toBeInstanceOf(Date);
      expect(p.papers.find((x) => x.paper === 'insurance')!.endsOn).toBeNull();
      // Truck papers and photos are tied to the truck; the person's are not.
      const truckFiles = p.files.filter((f) => f.vehicleId === p.vehicleId).map((f) => f.kind);
      expect(truckFiles.sort()).toEqual(
        [
          'insurance',
          'registration',
          'roadworthy',
          'truck_back',
          'truck_front',
          'truck_side',
        ].sort(),
      );
      const agreed = await ctx.prisma.policyAcceptance.findMany({
        where: { userId: driver.userId, app: 'driver' },
      });
      expect(agreed.map((a) => a.policyId).sort()).toEqual([
        'conduct',
        'prohibited-cargo',
        'safety',
      ]);
      const audit = await ctx.prisma.auditEvent.findFirst({
        where: { driverId: driver.userId, action: 'driver.registration_sent' },
      });
      expect(audit?.vehicleId).toBe(p.vehicleId);
    });

    it('then waits: status says checking, papers are locked, it cannot be sent twice', async () => {
      const { driver, form } = await registeredDriver(ctx, IP);
      const status = await driver.as.get('/drivers/me/registration/status').expect(200);
      expect(status.body).toMatchObject({
        approval: 'pending',
        firstName: 'Kofi',
        checks: [
          { label: 'Phone number', state: 'done' },
          { label: 'ID and licence', state: 'checking' },
          { label: 'Truck papers', state: 'checking' },
        ],
        fixes: [],
      });
      expect(status.body).not.toHaveProperty('fix');
      await driver.as
        .put('/drivers/me/documents/selfie')
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg())
        .expect(409);
      await driver.as.post('/drivers/me/registration').send(form).expect(409);
      await driver.as.post('/drivers/me/welcomed').expect(409, { code: 'NOT_APPROVED' });

      const profile = await driver.as.get('/drivers/me/profile').expect(200);
      expect(profile.body.truckName).toBe('Kia Bongo');
      const trucks = await driver.as.get('/drivers/me/trucks').expect(200);
      expect(trucks.body).toEqual([
        expect.objectContaining({
          name: 'Kia Bongo',
          image: 'light-kia-bongo',
          status: 'checking',
        }),
      ]);
      const papers = await driver.as.get('/drivers/me/documents').expect(200);
      expect((papers.body as { id: string }[]).map((x) => x.id)).toEqual([
        'roadworthy',
        'licence',
        'ghana-card',
        'insurance',
        'registration',
      ]);
      expect((papers.body as { status: string }[]).every((x) => x.status === 'checking')).toBe(
        true,
      );
    });

    it('refuses a plate already on a truck in use, however it is written', async () => {
      const plate = uniquePlate();
      const first = await phoneSignIn(ctx, IP, 'driver');
      await sendPhotos(first);
      await first.as
        .post('/drivers/me/registration')
        .send(await registrationForm(ctx, plate))
        .expect(200);

      const second = await phoneSignIn(ctx, IP, 'driver');
      await sendPhotos(second);
      const respaced = plate.replace(/\s+/g, '').toLowerCase();
      const res = await second.as
        .post('/drivers/me/registration')
        .send(await registrationForm(ctx, respaced))
        .expect(409);
      expect(res.body).toEqual({ code: 'PLATE_TAKEN' });
    });

    it('frees the plate and deletes the photos when the driver deletes the account', async () => {
      const { driver, form } = await registeredDriver(ctx, IP);
      const keys = (
        await ctx.prisma.driverFile.findMany({ where: { driverId: driver.userId } })
      ).map((f) => f.storageKey);
      await driver.as.delete('/drivers/me').expect(200);
      for (const key of keys) await expect(ctx.storage.read(key)).rejects.toThrow();
      expect(await ctx.prisma.driverFile.count({ where: { driverId: driver.userId } })).toBe(0);

      const next = await phoneSignIn(ctx, IP, 'driver');
      await sendPhotos(next);
      await next.as
        .post('/drivers/me/registration')
        .send(await registrationForm(ctx, form.truck.plate))
        .expect(200);
    });
  });
});
