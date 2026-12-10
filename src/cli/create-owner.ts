/**
 * Creates the first owner account, once, when there are no staff yet. Everyone else is
 * invited from the dashboard (Team, step 4).
 *
 *   read -s OWNER_PASSWORD && export OWNER_PASSWORD   # typed, not saved in shell history
 *   OWNER_EMAIL=you@company.com OWNER_NAME="Your Name" pnpm staff:create-owner
 *
 * Prints the authenticator-app link once: add it to an authenticator app straight away.
 * The secret is stored encrypted and is never shown again.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PERMISSIONS } from '../access/permissions.js';
import { StaffAuthService } from '../admin-auth/staff-auth.service.js';
import { base32, newTotpSecret, otpauthUri } from '../auth/totp.js';
import { type Env, validateEnv } from '../config/env.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaClient } from '../generated/prisma/client.js';

async function main() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const env = validateEnv(process.env);
  const email = (process.env.OWNER_EMAIL ?? '').trim().toLowerCase();
  const fullName = (process.env.OWNER_NAME ?? '').trim();
  const password = process.env.OWNER_PASSWORD ?? '';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Set OWNER_EMAIL to an email');
  if (fullName.length < 2) throw new Error('Set OWNER_NAME to the owner’s full name');
  if (password.length < 12) throw new Error('OWNER_PASSWORD must have at least 12 characters');

  const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
  const crypto = new CryptoService(config);
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
  });
  try {
    // The local Dev Tester (db:seed:dev, development only) does not count.
    if (
      (await prisma.staff.count({ where: { NOT: { email: { endsWith: '@dev.tonx.test' } } } })) > 0
    ) {
      throw new Error('Staff accounts already exist. Invite people from the dashboard instead.');
    }
    const secret = newTotpSecret();
    const owner = await prisma.$transaction(async (tx) => {
      const created = await tx.staff.create({
        data: {
          email,
          fullName,
          role: 'owner',
          permissions: [...PERMISSIONS],
          status: 'active',
          passwordHash: await StaffAuthService.hashPassword(password),
          totpSecret: crypto.encrypt(secret),
          totpEnabledAt: new Date(),
        },
      });
      await tx.auditEvent.create({
        data: {
          id: randomUUID(),
          actorType: 'system',
          actorRole: 'Set-up command',
          actorName: 'staff:create-owner',
          action: 'staff.owner_created',
          category: 'administration',
          resourceType: 'staff',
          resourceId: created.id,
          resourceName: fullName,
          outcome: 'success',
          source: 'api',
          security: true,
          staffId: created.id,
        },
      });
      return created;
    });
    console.log(`\nOwner account created for ${owner.fullName} <${owner.email}>.`);
    console.log('\nAdd this to an authenticator app now (it is not shown again):');
    console.log(`  ${otpauthUri(secret, owner.email)}`);
    console.log(`  or type the key: ${base32(secret)}\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(`\nCould not create the owner: ${(err as Error).message}\n`);
  process.exitCode = 1;
});
