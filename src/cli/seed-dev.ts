/**
 * DEVELOPMENT ONLY: fills the local database with demo accounts (D-046), replacing the
 * phone numbers the app mocks used. Run again at any time to reset them.
 *
 *   pnpm db:seed:dev
 *
 * Refuses to run in production or against a database that is not on this computer.
 * Sign-in codes appear in the API's log (`pnpm start:dev`), as for any number.
 *
 * Phone users:
 *   +233 24 555 0142  customer Ama Owusu (with a saved home)
 *   +233 24 555 0199  driver Kwame Mensah, approved (insurance ends in 11 days)
 *   +233 24 555 0177  driver Emmanuel Ofori, waiting for approval (photos to review)
 *   +233 24 555 0166  driver Kojo Asante, sent back: roadworthy photo to retake
 *   +233 20 000 0100… one approved demo driver per shown truck type (D-050)
 *   any other number  a new account
 *
 * Promo codes: FIRSTLOAD (GH₵ 20 off a first trip), TEMAPORT (10% off containers).
 *
 * Staff (admin dashboard), a test account with every permission, not an owner:
 *   email     dev.tester@dev.tonx.test
 *   password  DEV_TESTER_PASSWORD below
 *   authenticator key DEV_TESTER_TOTP_KEY below (add it to an authenticator app)
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import type { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PERMISSIONS } from '../access/permissions.js';
import { StaffAuthService } from '../admin-auth/staff-auth.service.js';
import { base32 } from '../auth/totp.js';
import { type Env, validateEnv } from '../config/env.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaClient, type CargoType, type PaperKind } from '../generated/prisma/client.js';
import { FILE_KINDS, toFileKind } from '../registration/papers.js';
import { StorageService } from '../storage/storage.service.js';

/** Test values for the local Dev Tester account only; never used anywhere else. */
export const DEV_TESTER_EMAIL = 'dev.tester@dev.tonx.test';
export const DEV_TESTER_PASSWORD = 'dev-only tester password 2026';
/** Base32 authenticator key (20 bytes). */
export const DEV_TESTER_TOTP_KEY = 'KRHU4WCEIVLFIRKTKRCVEUSLIVMTEMBS';

const day = 86_400_000;
const date = (days: number) =>
  new Date(`${new Date(Date.now() + days * day).toISOString().slice(0, 10)}T00:00:00Z`);

function fromBase32(s: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of s) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const bytes = bits.match(/.{8}/g) ?? [];
  return Buffer.from(bytes.map((b) => parseInt(b, 2)));
}

/** A plain coloured PNG, so the admin review has real pictures to show. */
function placeholderPng(width: number, height: number, [r, g, b]: [number, number, number]) {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3);
  // A darker band across the middle, like a card or a plate.
  const band = Buffer.from(row.map((v, i) => (i === 0 ? 0 : Math.floor(v * 0.6))));
  const rows = Array.from({ length: height }, (_, y) =>
    y > height * 0.4 && y < height * 0.6 ? band : row,
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const COLOURS: Record<string, [number, number, number]> = {
  'ghana-card-front': [96, 140, 200],
  'ghana-card-back': [120, 160, 210],
  selfie: [210, 170, 130],
  licence: [230, 200, 90],
  roadworthy: [120, 190, 140],
  insurance: [190, 140, 200],
  registration: [200, 120, 110],
  'truck-front': [150, 150, 160],
  'truck-side': [140, 140, 150],
  'truck-back': [130, 130, 140],
};

/** Demo phone numbers of the booking demo fleet (one per shown truck type). */
const FLEET_PHONES = Array.from(
  { length: 20 },
  (_, i) => `+2332000001${String(i).padStart(2, '0')}`,
);

/**
 * Booking demo data (D-050): a checked demo truck for every shown type and the promo
 * codes the mocks used. `pnpm db:seed:dev -- --booking-demo` runs only this part, so the
 * other demo accounts keep their state.
 */
async function seedBookingDemo(prisma: PrismaClient, testerId: string) {
  await prisma.booking.deleteMany({ where: { customer: { phone: { in: FLEET_PHONES } } } });
  await prisma.user.deleteMany({ where: { phone: { in: FLEET_PHONES } } });
  await prisma.vehicle.deleteMany({ where: { plate: { startsWith: 'GD 10' } } });
  const fleetPhones = FLEET_PHONES;
  // A demo truck for every shown type, with capabilities an admin has checked, so the
  // customer app's quotes and bookings can be tried (D-050). Nobody can sign in as them
  // usefully until dispatch exists; they are data, not people.
  const FLEET: Record<string, { kg: number; km: number | null; cargo: CargoType[] }> = {
    light: { kg: 3500, km: 300, cargo: ['general', 'building', 'food'] },
    cargo: { kg: 12000, km: null, cargo: ['general', 'building', 'food', 'cold', 'livestock'] },
    towing: { kg: 8000, km: 600, cargo: ['vehicles'] },
    container: { kg: 30000, km: null, cargo: ['containers', 'general'] },
  };
  const types = await prisma.truckType.findMany();
  const shown = types.filter((t) => !t.hidden).sort((a, b) => a.sortOrder - b.sortOrder);
  for (const [i, t] of shown.slice(0, fleetPhones.length).entries()) {
    const f = FLEET[t.category];
    const vehicle = await prisma.vehicle.create({
      data: {
        truckTypeId: t.id,
        plate: `GD 10${String(i).padStart(2, '0')}-26`,
        activePlate: `GD10${String(i).padStart(2, '0')}26`,
        year: 2019,
        colour: 'White',
        maxLoadKg: t.maxKg ?? f.kg,
        owner: 'driver',
        maxDistanceKm: f.km,
        cargoTypes: f.cargo,
        capabilitiesVerifiedAt: new Date(),
        capabilitiesVerifiedById: testerId,
      },
    });
    await prisma.user.create({
      data: {
        phone: fleetPhones[i],
        phoneVerifiedAt: new Date(),
        driver: {
          create: {
            fullName: `Demo driver (${t.name})`,
            city: 'Accra',
            dateOfBirth: new Date('1985-06-01T00:00:00Z'),
            approval: 'approved',
            submittedAt: new Date(),
            approvedAt: new Date(),
            approvedById: testerId,
            welcomedAt: new Date(),
            vehicleId: vehicle.id,
            journeys: {
              create: {
                maxDistanceKm: null,
                maxHours: 24,
                journeyTypes: ['local', 'intercity', 'interregional', 'overnight'],
                regions: ['Greater Accra', 'Ashanti', 'Central', 'Eastern'],
                routes: '',
              },
            },
          },
        },
      },
    });
  }

  // Promo codes the mocks used (FIRSTLOAD: first trip; TEMAPORT: containers).
  const endOfYear = new Date(`${new Date().getUTCFullYear()}-12-31`);
  const inDays = (n: number) =>
    new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime() + n * 86_400_000;
  for (const p of [
    {
      code: 'FIRSTLOAD',
      kind: 'cedis' as const,
      amount: 20,
      worksOn: 'all' as const,
      firstTripOnly: true,
      maxUses: 1000,
      lastDay: endOfYear,
    },
    {
      code: 'TEMAPORT',
      kind: 'percent' as const,
      amount: 10,
      worksOn: 'container' as const,
      firstTripOnly: false,
      maxUses: 200,
      lastDay: new Date(inDays(37)),
    },
  ]) {
    await prisma.promo.upsert({
      where: { code: p.code },
      create: { ...p, createdById: testerId },
      update: { ...p, stoppedAt: null, stoppedById: null, stopReason: null },
    });
  }
}

async function main() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const env = validateEnv(process.env);
  const host = new URL(env.DATABASE_URL).hostname;
  if (env.NODE_ENV === 'production' || !['localhost', '127.0.0.1', '::1'].includes(host)) {
    throw new Error('db:seed:dev only runs against a local development database');
  }
  if (new URL(env.DATABASE_URL).pathname.endsWith('_test')) {
    throw new Error('db:seed:dev is for the development database, not the test one');
  }

  const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
  const crypto = new CryptoService(config);
  const storage = new StorageService(config);
  await storage.onModuleInit();
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
  });

  try {
    const tester = await prisma.staff.upsert({
      where: { email: DEV_TESTER_EMAIL },
      create: {
        email: DEV_TESTER_EMAIL,
        fullName: 'Dev Tester',
        role: 'dispatcher',
        permissions: [...PERMISSIONS],
        status: 'active',
        passwordHash: await StaffAuthService.hashPassword(DEV_TESTER_PASSWORD),
        totpSecret: crypto.encrypt(fromBase32(DEV_TESTER_TOTP_KEY)),
        totpEnabledAt: new Date(),
      },
      update: {
        permissions: [...PERMISSIONS],
        status: 'active',
        passwordHash: await StaffAuthService.hashPassword(DEV_TESTER_PASSWORD),
        totpSecret: crypto.encrypt(fromBase32(DEV_TESTER_TOTP_KEY)),
        failedLogins: 0,
        lockedUntil: null,
      },
    });

    if (process.argv.includes('--booking-demo')) {
      await seedBookingDemo(prisma, tester.id);
      console.log('Booking demo is ready: a demo truck per type, FIRSTLOAD and TEMAPORT.');
      return;
    }

    // Start the demo phone accounts from scratch.
    const phones = ['+233245550142', '+233245550199', '+233245550177', '+233245550166'];
    const plates = ['GT482124', 'AS772023', 'GT339121'];
    const old = await prisma.driverFile.findMany({
      where: { driver: { user: { phone: { in: phones } } } },
    });
    // Their bookings first (bookings keep the customer; promo uses go with the booking).
    await prisma.booking.deleteMany({ where: { customer: { phone: { in: phones } } } });
    await prisma.user.deleteMany({ where: { phone: { in: phones } } });
    await prisma.vehicle.deleteMany({ where: { activePlate: { in: plates } } });
    await storage.removeQuietly(old.map((f) => f.storageKey));

    await prisma.user.create({
      data: {
        phone: '+233245550142',
        phoneVerifiedAt: new Date(),
        customer: {
          create: {
            fullName: 'Ama Owusu',
            bookingFor: 'personal',
            places: {
              create: {
                kind: 'home',
                title: 'Home',
                subtitle: 'Osu, Oxford Street',
                area: 'Osu',
                lat: 5.5571,
                lng: -0.1818,
              },
            },
          },
        },
      },
    });

    const types = await prisma.truckType.findMany();
    const typeId = (name: string) => types.find((t) => t.name === name)!.id;

    const driver = async (d: {
      phone: string;
      name: string;
      city: string;
      truck: string;
      plate: string;
      approval: 'pending' | 'needs_fix' | 'approved';
      verdict: (paper: PaperKind) => 'unchecked' | 'ok' | 'redo';
      ends: { licence: number; roadworthy: number; insurance: number | null };
      sentHoursAgo: number;
    }) => {
      const vehicle = await prisma.vehicle.create({
        data: {
          truckTypeId: typeId(d.truck),
          plate: d.plate,
          activePlate: d.plate.replace(/[\s-]/g, ''),
          year: 2017,
          colour: 'White',
          maxLoadKg: 3000,
          owner: 'driver',
          maxDistanceKm: 300,
          cargoTypes: ['general', 'building'],
        },
      });
      const user = await prisma.user.create({
        data: {
          phone: d.phone,
          phoneVerifiedAt: new Date(),
          driver: {
            create: {
              fullName: d.name,
              city: d.city,
              dateOfBirth: new Date('1988-03-14T00:00:00Z'),
              emergencyName: 'Akosua Mensah',
              emergencyPhone: '+233245550111',
              approval: d.approval,
              submittedAt: new Date(Date.now() - d.sentHoursAgo * 3_600_000),
              vehicleId: vehicle.id,
              ...(d.approval === 'approved' && { approvedAt: new Date(), approvedById: tester.id }),
              ...(d.approval === 'needs_fix' && {
                sentBackAt: new Date(Date.now() - 3_600_000),
                sentBackById: tester.id,
                sentBackReason: 'photo' as const,
                sentBackMessage:
                  'Your roadworthy photo is blurred. Take it again and we will recheck it first.',
              }),
              journeys: {
                create: {
                  maxDistanceKm: 100,
                  maxHours: 8,
                  journeyTypes: ['local', 'intercity'],
                  regions: ['Greater Accra'],
                  routes: '',
                },
              },
            },
          },
        },
      });
      const vehiclePart = (k: string) =>
        ['roadworthy', 'insurance', 'registration'].includes(k) || k.startsWith('truck-');
      for (const kind of FILE_KINDS) {
        const png = placeholderPng(480, 300, COLOURS[kind]);
        const key = `drivers/${user.id}/${kind}/${randomUUID()}.png`;
        await storage.put(key, png, 'image/png');
        await prisma.driverFile.create({
          data: {
            driverId: user.id,
            kind: toFileKind(kind),
            vehicleId: vehiclePart(kind) ? vehicle.id : null,
            storageKey: key,
            contentType: 'image/png',
            sizeBytes: png.length,
            sha256: createHash('sha256').update(png).digest('hex'),
            createdAt: new Date(Date.now() - d.sentHoursAgo * 3_600_000),
          },
        });
      }
      const papers: PaperKind[] = [
        'ghana_card',
        'selfie',
        'licence',
        'roadworthy',
        'insurance',
        'registration',
      ];
      await prisma.driverPaper.createMany({
        data: papers.map((paper) => ({
          driverId: user.id,
          paper,
          vehicleId: ['roadworthy', 'insurance', 'registration'].includes(paper)
            ? vehicle.id
            : null,
          verdict: d.verdict(paper),
          endsOn:
            paper === 'licence'
              ? date(d.ends.licence)
              : paper === 'roadworthy'
                ? date(d.ends.roadworthy)
                : paper === 'insurance' && d.ends.insurance !== null
                  ? date(d.ends.insurance)
                  : null,
          ...(d.verdict(paper) !== 'unchecked' && {
            checkedAt: new Date(),
            checkedById: tester.id,
          }),
        })),
      });
    };

    await driver({
      phone: '+233245550199',
      name: 'Kwame Mensah',
      city: 'Accra',
      truck: 'Kia Bongo',
      plate: 'GT 4821-24',
      approval: 'approved',
      verdict: () => 'ok',
      ends: { licence: 611, roadworthy: 146, insurance: 11 },
      sentHoursAgo: 24 * 30,
    });
    await driver({
      phone: '+233245550177',
      name: 'Emmanuel Ofori',
      city: 'Kumasi',
      truck: 'Kia Mighty',
      plate: 'AS 7720-23',
      approval: 'pending',
      verdict: () => 'unchecked',
      ends: { licence: 900, roadworthy: 160, insurance: null },
      sentHoursAgo: 26,
    });
    await driver({
      phone: '+233245550166',
      name: 'Kojo Asante',
      city: 'Tema',
      truck: 'Rhino',
      plate: 'GT 3391-21',
      approval: 'needs_fix',
      verdict: (p) => (p === 'roadworthy' ? 'redo' : 'ok'),
      ends: { licence: 700, roadworthy: 120, insurance: 300 },
      sentHoursAgo: 50,
    });

    await seedBookingDemo(prisma, tester.id);

    console.log('Demo accounts are ready (see src/cli/seed-dev.ts for the list).');
    console.log(
      `Dev Tester: ${DEV_TESTER_EMAIL}; password and authenticator key in src/cli/seed-dev.ts`,
    );
    console.log(
      `Authenticator key check: ${base32(fromBase32(DEV_TESTER_TOTP_KEY)) === DEV_TESTER_TOTP_KEY ? 'ok' : 'WRONG'}`,
    );
  } finally {
    await prisma.$disconnect();
    storage.onApplicationShutdown();
  }
}

await main();
