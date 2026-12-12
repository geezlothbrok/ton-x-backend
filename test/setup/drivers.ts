import { randomBytes, randomInt } from 'node:crypto';
import { FILE_KINDS } from '../../src/registration/papers.js';
import type { createTestApp } from './app.js';
import { phoneSignIn, type SignedInUser } from './clients.js';
import { uniquePhone } from './prisma.js';

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

/**
 * A photo the server accepts: a well-formed JPEG (start, JFIF header, one scan, end) with
 * random picture data. Not a viewable image, but the server only checks the structure.
 */
export function fakeJpeg(size = 4096): Buffer {
  const head = Buffer.from([
    ...[0xff, 0xd8],
    ...[0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0],
    ...[0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0],
  ]);
  // Picture data never holds a bare 0xFF (it would start a marker).
  const data = randomBytes(Math.max(size - head.length - 2, 16)).map((x) =>
    x === 0xff ? 0xfe : x,
  );
  return Buffer.concat([head, data, Buffer.from([0xff, 0xd9])]);
}

/** A well-formed PNG (signature, header, data, end) with random picture data. */
export function fakePng(size = 4096): Buffer {
  const chunk = (name: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(name, 'latin1'), data, Buffer.alloc(4)]);
  };
  const header = Buffer.from([0, 0, 0, 16, 0, 0, 0, 16, 8, 2, 0, 0, 0]);
  const fixed = 8 + 25 + 12 + 12;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', randomBytes(Math.max(size - fixed, 16))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A plate no other test uses, written with odd spacing to show it is tidied. */
export const uniquePlate = () =>
  `${['GT', 'GR', 'GW', 'AS', 'NR'][randomInt(5)]}${randomInt(1000, 10000)} - ${randomInt(10, 27)}`;

export async function sendPhotos(driver: SignedInUser, kinds: readonly string[] = FILE_KINDS) {
  for (const kind of kinds) {
    await driver.as
      .put(`/drivers/me/documents/${kind}`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg())
      .expect(200);
  }
}

export async function truckTypeId(ctx: Ctx, name = 'Kia Bongo') {
  return (await ctx.prisma.truckType.findFirstOrThrow({ where: { name } })).id;
}

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

export async function registrationForm(ctx: Ctx, plate = uniquePlate()) {
  return {
    personal: {
      fullName: 'Kofi Boateng',
      dateOfBirth: '1990-03-14',
      city: 'Accra',
      emergencyName: 'Ama Boateng',
      emergencyPhone: uniquePhone(),
    },
    truckTypeId: await truckTypeId(ctx),
    truck: {
      plate,
      year: 2017,
      colour: 'White',
      maxLoadTonnes: 1.2,
      owner: 'me' as const,
    },
    journeys: {
      truck: { maxDistanceKm: 300, cargoTypes: ['general', 'building'], restrictions: '' },
      driver: {
        longTrips: true,
        maxDistanceKm: 100,
        maxHours: 8,
        journeyTypes: ['local', 'intercity'],
        regions: ['Greater Accra', 'Eastern'],
        routes: 'Accra to Koforidua',
      },
    },
    // What the driver app sends before legal approval (version text as shown, D-047).
    agreed: [
      'safety@1.0 — Draft for review',
      'conduct@1.0 — Draft for review',
      'prohibited-cargo@1.0 · 2027-01-15',
    ],
    papers: { licence: inDays(900), roadworthy: inDays(160) },
  };
}

/** A driver who has sent all photos and the form; now waiting for approval. */
export async function registeredDriver(ctx: Ctx, ip: string) {
  const driver = await phoneSignIn(ctx, ip, 'driver');
  await sendPhotos(driver);
  const form = await registrationForm(ctx);
  await driver.as.post('/drivers/me/registration').send(form).expect(200);
  return { driver, form };
}

export { inDays };
