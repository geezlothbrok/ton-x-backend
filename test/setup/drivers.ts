import { randomBytes, randomInt } from 'node:crypto';
import { FILE_KINDS } from '../../src/registration/papers.js';
import type { createTestApp } from './app.js';
import { phoneSignIn, type SignedInUser } from './clients.js';
import { uniquePhone } from './prisma.js';

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

/** Bytes that start like a JPEG photo (enough for the server's checks; not a real image). */
export function fakeJpeg(size = 4096): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    randomBytes(size - 6),
    Buffer.from([0xff, 0xd9]),
  ]);
}

export function fakePng(size = 4096): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    randomBytes(size - 8),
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
