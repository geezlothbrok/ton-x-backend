import { validateEnv } from './env.js';

const base = {
  DATABASE_URL: 'postgresql://tonx:tonx@localhost:5432/tonx',
  REDIS_URL: 'redis://localhost:6379',
  AUTH_ACCESS_SECRET: 'a'.repeat(32),
  AUTH_HASH_SECRET: 'h'.repeat(32),
  AUTH_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  STORAGE_ENDPOINT: 'http://127.0.0.1:8333',
  STORAGE_BUCKET: 'tonx-dev',
  STORAGE_ACCESS_KEY: 'key',
  STORAGE_SECRET_KEY: 'secret',
};

describe('validateEnv', () => {
  it('applies defaults', () => {
    const env = validateEnv(base);
    expect(env.PORT).toBe(3000);
    expect(env.NODE_ENV).toBe('development');
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:5173']);
    expect(env.SWAGGER_ENABLED).toBeUndefined();
  });

  it('parses CORS origins and booleans', () => {
    const env = validateEnv({
      ...base,
      CORS_ORIGINS: 'https://admin.tonx.example, http://localhost:5173',
      SWAGGER_ENABLED: 'false',
      PORT: '4000',
    });
    expect(env.CORS_ORIGINS).toEqual(['https://admin.tonx.example', 'http://localhost:5173']);
    expect(env.SWAGGER_ENABLED).toBe(false);
    expect(env.PORT).toBe(4000);
  });

  it('refuses to start without a database URL', () => {
    expect(() => validateEnv({ REDIS_URL: base.REDIS_URL })).toThrow(/DATABASE_URL/);
  });

  it('rejects a non-postgres database URL', () => {
    expect(() => validateEnv({ ...base, DATABASE_URL: 'mysql://x@localhost/db' })).toThrow(
      /DATABASE_URL/,
    );
  });

  it('refuses short secrets and a wrong-sized encryption key', () => {
    expect(() => validateEnv({ ...base, AUTH_ACCESS_SECRET: 'short' })).toThrow(
      /AUTH_ACCESS_SECRET/,
    );
    expect(() =>
      validateEnv({ ...base, AUTH_ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') }),
    ).toThrow(/AUTH_ENCRYPTION_KEY/);
  });

  it('uses the development text stand-in by default, but refuses it in production', () => {
    expect(validateEnv(base).SMS_PROVIDER).toBe('log');
    expect(() => validateEnv({ ...base, NODE_ENV: 'production' })).toThrow(/SMS_PROVIDER/);
  });

  it('refuses the development push stand-in in production', () => {
    expect(validateEnv(base).PUSH_PROVIDER).toBe('log');
    expect(() => validateEnv({ ...base, NODE_ENV: 'production' })).toThrow(/PUSH_PROVIDER/);
  });

  it('refuses an insecure staff cookie in production', () => {
    expect(() => validateEnv({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'false' })).toThrow(
      /COOKIE_SECURE/,
    );
  });

  it('reads which proxies to trust, and refuses trusting every proxy', () => {
    expect(validateEnv(base).TRUST_PROXY).toBe(false);
    expect(validateEnv({ ...base, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
    expect(validateEnv({ ...base, TRUST_PROXY: 'loopback' }).TRUST_PROXY).toBe('loopback');
    expect(() => validateEnv({ ...base, TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
  });

  it('refuses plain-http storage and bucket creation in production', () => {
    const prod = {
      ...base,
      NODE_ENV: 'production',
      SMS_PROVIDER: 'log',
    };
    expect(() => validateEnv(prod)).toThrow(/STORAGE_ENDPOINT: must use https/);
    expect(() =>
      validateEnv({
        ...prod,
        STORAGE_ENDPOINT: 'https://s3.example.com',
        STORAGE_CREATE_BUCKET: 'true',
      }),
    ).toThrow(/STORAGE_CREATE_BUCKET/);
  });

  it('rejects an invalid bucket name', () => {
    expect(() => validateEnv({ ...base, STORAGE_BUCKET: 'Has Spaces' })).toThrow(/STORAGE_BUCKET/);
  });
});
