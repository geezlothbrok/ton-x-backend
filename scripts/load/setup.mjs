import { randomBytes, randomInt } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { DIST } from './api.mjs';

/** Loads a module from the compiled copy of src/ (the same code the API copy runs). */
const compiled = (path) => import(pathToFileURL(join(DIST, path)).href);

/** Runs `fn` over `items`, at most `limit` at once. */
export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** A distinct private address per simulated phone, sent as X-Forwarded-For (TRUST_PROXY=loopback). */
export const ipOf = (i) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;

async function post(base, path, ip, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null, res };
}

/**
 * Signs a customer or driver in through the real routes, as test/setup/clients.ts does:
 * POST /auth/{app}/code, read the code from the log sender, POST /auth/{app}/verify.
 */
export async function phoneSignIn(api, app, phone, ip) {
  const code = api.codeFor(phone);
  const asked = await post(api.base, `/auth/${app}/code`, ip, { phone });
  if (asked.status !== 200) {
    code.catch(() => undefined);
    throw new Error(`code for ${phone}: ${asked.status} ${JSON.stringify(asked.data)}`);
  }
  const v = await post(api.base, `/auth/${app}/verify`, ip, { phone, code: await code });
  if (v.status !== 200) throw new Error(`verify ${phone}: ${v.status} ${JSON.stringify(v.data)}`);
  return { app, phone, ip, userId: v.data.user.id, token: v.data.tokens.accessToken };
}

/** A plate per driver of this run (GT, a 4-digit number from the index, a year). */
const plateOf = (i) => `GT${String(1000 + i).padStart(4, '0')}${randomInt(10, 27)}`;

/**
 * Users for one run, on the freshly reset test database:
 * - a truck type only this run uses (named "Test …" so the e2e reset removes it), priced;
 * - drivers and customers signed in through the real code routes;
 * - drivers approved with a truck of that type, with Prisma, exactly as the dispatch e2e
 *   test's `driver()` helper does (test/dispatch/dispatch.e2e-spec.ts);
 * - staff created with Prisma as test/setup/clients.ts `createStaff` does (password hash
 *   and authenticator secret made by the app's own code), then signed in through
 *   /admin/auth/login and /admin/auth/totp.
 */
export async function createUsers({ api, env, drivers, customers, staff, concurrency = 25 }) {
  const { PrismaClient } = await compiled('generated/prisma/client.js');
  const { CryptoService } = await compiled('crypto/crypto.service.js');
  const { StaffAuthService } = await compiled('admin-auth/staff-auth.service.js');
  const { counterAt, newTotpSecret, totpAt } = await compiled('auth/totp.js');
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
  });
  try {
    const name = `Test load ${randomBytes(3).toString('hex')}`;
    const type = await prisma.truckType.create({
      data: {
        name,
        nameKey: name.toLowerCase(),
        category: 'light',
        canCarry: 'Up to 1.5 tonnes',
        goodFor: 'Load test',
        hidden: false,
        sortOrder: 0,
        price: { create: { baseP: 10_000, perKmP: 1_000 } },
      },
    });

    // One random block of phone numbers per run (+2332 and 8 digits, like uniquePhone()).
    const first = randomInt(0, 90_000_000);
    const phoneOf = (i) => `+2332${String(first + i).padStart(8, '0')}`;
    const people = [
      ...Array.from({ length: drivers }, (_, i) => ({ app: 'driver', i })),
      ...Array.from({ length: customers }, (_, i) => ({ app: 'customer', i: drivers + i })),
    ];
    const t0 = Date.now();
    const signed = await pool(people, concurrency, (p) =>
      phoneSignIn(api, p.app, phoneOf(p.i), ipOf(p.i + 1)),
    );
    const signInSec = (Date.now() - t0) / 1000;

    const driverUsers = signed.filter((u) => u.app === 'driver');
    const customerUsers = signed.filter((u) => u.app === 'customer');
    await pool(driverUsers, 10, async (d, i) => {
      const plate = plateOf(i);
      const v = await prisma.vehicle.create({
        data: {
          truckTypeId: type.id,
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
      await prisma.driverProfile.update({
        where: { userId: d.userId },
        data: {
          fullName: `Load Driver ${i + 1}`,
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
    });

    const crypto = new CryptoService({ get: (k) => env[k] });
    const password = `load-test-only ${randomBytes(6).toString('hex')}`;
    const passwordHash = await StaffAuthService.hashPassword(password);
    const staffUsers = [];
    for (let i = 0; i < staff; i++) {
      const secret = newTotpSecret();
      const s = await prisma.staff.create({
        data: {
          email: `staff.load.${randomBytes(4).toString('hex')}@tonx.test`,
          fullName: `Load Staff ${i + 1}`,
          role: 'dispatcher',
          permissions: ['bookings.view', 'live.view'],
          status: 'active',
          passwordHash,
          totpSecret: crypto.encrypt(secret),
          totpEnabledAt: new Date(),
        },
      });
      const ip = ipOf(250_000 + i);
      const login = await post(api.base, '/admin/auth/login', ip, { email: s.email, password });
      if (login.status !== 200) throw new Error(`staff login: ${login.status}`);
      const totp = await post(api.base, '/admin/auth/totp', ip, {
        ticket: login.data.ticket,
        code: totpAt(secret, counterAt(Date.now())),
      });
      if (totp.status !== 200) throw new Error(`staff totp: ${totp.status}`);
      const cookie = totp.res.headers
        .getSetCookie()
        .find((c) => c.startsWith('tonx_admin='))
        ?.split(';')[0];
      if (!cookie) throw new Error('staff sign-in gave no session cookie');
      staffUsers.push({ app: 'staff', ip, cookie, origin: env.CORS_ORIGINS });
    }

    return {
      typeId: type.id,
      drivers: driverUsers,
      customers: customerUsers,
      staff: staffUsers,
      signInSec,
    };
  } finally {
    await prisma.$disconnect();
  }
}
