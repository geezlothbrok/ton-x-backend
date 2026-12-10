import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { testPrisma, uniquePhone } from '../setup/prisma.js';

/** The rules the database enforces on people, staff, sessions and codes. */
describe('people and access (database rules)', () => {
  let db: PrismaClient;

  beforeAll(() => {
    db = testPrisma();
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  const newStaff = (over: Record<string, unknown> = {}) =>
    db.staff.create({
      data: {
        email: `owner.${randomBytes(4).toString('hex')}@tonx.test`,
        fullName: 'Test Owner',
        role: 'owner',
        permissions: ['team.view', 'team.manage'],
        ...over,
      },
    });

  it('gives new rows time-ordered UUID v7 ids', async () => {
    const a = await db.user.create({ data: { phone: uniquePhone() } });
    const b = await db.user.create({ data: { phone: uniquePhone() } });
    expect(a.id[14]).toBe('7');
    expect(b.id > a.id).toBe(true);
  });

  it('one person can be a customer and a driver with the same phone number', async () => {
    const user = await db.user.create({
      data: {
        phone: uniquePhone(),
        customer: { create: { fullName: 'Ama Owusu' } },
        driver: { create: { fullName: 'Ama Owusu' } },
      },
      include: { customer: true, driver: true },
    });
    expect(user.customer?.offers).toBe(false);
    expect(user.driver?.approval).toBe('registering');
    expect(user.driver?.promotions).toBe(false);
  });

  it('refuses phone numbers that are not in +233… (E.164) form', async () => {
    await expect(db.user.create({ data: { phone: '0245550142' } })).rejects.toThrow(
      /users_phone_e164/,
    );
  });

  it('refuses two accounts with the same phone number', async () => {
    const phone = uniquePhone();
    await db.user.create({ data: { phone } });
    await expect(db.user.create({ data: { phone } })).rejects.toThrow();
  });

  it('a deleted account keeps no phone number, so the number can sign up again', async () => {
    const phone = uniquePhone();
    const old = await db.user.create({ data: { phone } });
    await expect(
      db.user.update({ where: { id: old.id }, data: { deletedAt: new Date() } }),
    ).rejects.toThrow(/users_deleted_has_no_phone/);
    await db.user.update({ where: { id: old.id }, data: { deletedAt: new Date(), phone: null } });
    await expect(db.user.create({ data: { phone } })).resolves.toBeDefined();
  });

  it('staff cannot be active without a password and an authenticator app', async () => {
    await expect(newStaff({ status: 'active' })).rejects.toThrow(/staff_active_is_secured/);
    await expect(
      newStaff({
        status: 'active',
        passwordHash: '$argon2id$placeholder',
        totpSecret: randomBytes(32),
        totpEnabledAt: new Date(),
      }),
    ).resolves.toBeDefined();
  });

  it('staff emails are stored in lower case', async () => {
    await expect(newStaff({ email: 'Owner@TONX.test' })).rejects.toThrow(/staff_email_lower/);
  });

  it('a session belongs to exactly one person, and admin sessions to staff', async () => {
    const user = await db.user.create({ data: { phone: uniquePhone() } });
    const staff = await newStaff();
    const expiresAt = new Date(Date.now() + 60_000);
    await expect(
      db.session.create({
        data: { app: 'admin', userId: user.id, staffId: staff.id, expiresAt },
      }),
    ).rejects.toThrow(/sessions_one_owner/);
    await expect(
      db.session.create({ data: { app: 'admin', userId: user.id, expiresAt } }),
    ).rejects.toThrow(/sessions_admin_is_staff/);
    await expect(
      db.session.create({ data: { app: 'driver', userId: user.id, expiresAt } }),
    ).resolves.toBeDefined();
  });

  it('refresh tokens record which token replaced them', async () => {
    const user = await db.user.create({ data: { phone: uniquePhone() } });
    const expiresAt = new Date(Date.now() + 60_000);
    const session = await db.session.create({
      data: { app: 'customer', userId: user.id, expiresAt },
    });
    const first = await db.refreshToken.create({
      data: { sessionId: session.id, tokenHash: randomBytes(32).toString('hex'), expiresAt },
    });
    const second = await db.refreshToken.create({
      data: { sessionId: session.id, tokenHash: randomBytes(32).toString('hex'), expiresAt },
    });
    await db.refreshToken.update({
      where: { id: first.id },
      data: { usedAt: new Date(), replacedById: second.id },
    });
    const chain = await db.refreshToken.findUnique({
      where: { id: second.id },
      include: { replaces: true },
    });
    expect(chain?.replaces?.id).toBe(first.id);
  });

  it('a block "until reviewed" has no end date, and 7 or 30 day blocks always have one', async () => {
    const user = await db.user.create({ data: { phone: uniquePhone() } });
    const staff = await newStaff();
    const base = {
      userId: user.id,
      scope: 'driver' as const,
      reason: 'Late twice',
      createdById: staff.id,
    };
    await expect(db.accountBlock.create({ data: { ...base, length: 'days_7' } })).rejects.toThrow(
      /account_blocks_until_matches_length/,
    );
    await expect(
      db.accountBlock.create({ data: { ...base, length: 'review', until: new Date() } }),
    ).rejects.toThrow(/account_blocks_until_matches_length/);
    const block = await db.accountBlock.create({
      data: { ...base, length: 'days_7', until: new Date(Date.now() + 7 * 864e5) },
    });
    // Stored with the same names the admin dashboard uses.
    const [row] = await db.$queryRaw<{ length: string }[]>`
      SELECT length::text FROM account_blocks WHERE id = ${block.id}::uuid`;
    expect(row?.length).toBe('7d');
  });

  it('a sign-in code cannot be tried more times than allowed', async () => {
    const code = await db.phoneCode.create({
      data: {
        phone: uniquePhone(),
        app: 'customer',
        purpose: 'sign_in',
        codeHash: 'x',
        expiresAt: new Date(Date.now() + 300_000),
      },
    });
    await db.phoneCode.update({ where: { id: code.id }, data: { attempts: 5 } });
    await expect(
      db.phoneCode.update({ where: { id: code.id }, data: { attempts: 6 } }),
    ).rejects.toThrow(/phone_codes_attempts_in_range/);
  });

  it('records each accepted policy version once per person and app', async () => {
    const user = await db.user.create({ data: { phone: uniquePhone() } });
    const data = { userId: user.id, app: 'customer' as const, policyId: 'safety', version: '1.0' };
    await db.policyAcceptance.create({ data });
    await expect(db.policyAcceptance.create({ data })).rejects.toThrow();
    await expect(
      db.policyAcceptance.create({ data: { ...data, version: '1.1' } }),
    ).resolves.toBeDefined();
  });
});
