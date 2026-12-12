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

  it('has no Google client IDs by default (Google sign-in off)', () => {
    expect(validateEnv(base).GOOGLE_CLIENT_IDS).toEqual([]);
    expect(validateEnv({ ...base, GOOGLE_CLIENT_IDS: '' }).GOOGLE_CLIENT_IDS).toEqual([]);
  });

  it('takes a comma-separated list of Google client IDs', () => {
    const env = validateEnv({
      ...base,
      GOOGLE_CLIENT_IDS:
        ' 123-web.apps.googleusercontent.com , 123-ios.apps.googleusercontent.com,',
    });
    expect(env.GOOGLE_CLIENT_IDS).toEqual([
      '123-web.apps.googleusercontent.com',
      '123-ios.apps.googleusercontent.com',
    ]);
  });

  it('refuses something that is not a Google client ID', () => {
    // The reversed iOS URL scheme is a common mix-up.
    expect(() =>
      validateEnv({ ...base, GOOGLE_CLIENT_IDS: 'com.googleusercontent.apps.123-ios' }),
    ).toThrow(/GOOGLE_CLIENT_IDS/);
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

  it('takes Apple and Firebase push settings, and needs both in production', () => {
    const apple = {
      APNS_KEY_FILE: '/keys/apns.p8',
      APNS_KEY_ID: 'ABC123DEFG',
      APNS_TEAM_ID: 'TEAM123456',
    };
    const google = { FCM_SERVICE_ACCOUNT_FILE: '/keys/firebase.json' };
    expect(validateEnv({ ...base, PUSH_PROVIDER: 'native', ...google }).PUSH_PROVIDER).toBe(
      'native',
    );
    expect(validateEnv({ ...base, PUSH_PROVIDER: 'native', ...apple }).APNS_KEY_ID).toBe(
      'ABC123DEFG',
    );
    expect(() => validateEnv({ ...base, PUSH_PROVIDER: 'native' })).toThrow(/PUSH_PROVIDER/);
    expect(() => validateEnv({ ...base, APNS_KEY_FILE: '/keys/apns.p8' })).toThrow(/APNS_KEY_FILE/);
    expect(() => validateEnv({ ...base, ...apple, APNS_KEY_ID: 'short' })).toThrow(/APNS_KEY_ID/);
    expect(
      validateEnv({ ...base, APNS_KEY_FILE: '', APNS_KEY_ID: '', APNS_TEAM_ID: '' }).APNS_KEY_FILE,
    ).toBeUndefined();
    const prod = { ...base, NODE_ENV: 'production', PUSH_PROVIDER: 'native' };
    expect(() => validateEnv({ ...prod, ...google })).toThrow(/needs both Apple/);
  });

  it('uses the distance estimate by default, but refuses it in production', () => {
    expect(validateEnv(base).MAPS_PROVIDER).toBe('estimate');
    expect(() => validateEnv({ ...base, NODE_ENV: 'production' })).toThrow(
      /MAPS_PROVIDER: "estimate" guesses road distances/,
    );
  });

  it('takes Google maps with its key, and needs the key', () => {
    const key = `AIza${'k'.repeat(35)}`;
    const env = validateEnv({ ...base, MAPS_PROVIDER: 'google', GOOGLE_MAPS_API_KEY: key });
    expect(env.MAPS_PROVIDER).toBe('google');
    expect(env.GOOGLE_MAPS_API_KEY).toBe(key);
    expect(() => validateEnv({ ...base, MAPS_PROVIDER: 'google' })).toThrow(
      /GOOGLE_MAPS_API_KEY: MAPS_PROVIDER "google" needs GOOGLE_MAPS_API_KEY/,
    );
    expect(() =>
      validateEnv({ ...base, MAPS_PROVIDER: 'google', GOOGLE_MAPS_API_KEY: '' }),
    ).toThrow(/needs GOOGLE_MAPS_API_KEY/);
    // A key that is not a Google API key, and the message does not repeat it.
    expect(() =>
      validateEnv({ ...base, MAPS_PROVIDER: 'google', GOOGLE_MAPS_API_KEY: 'not-a-key-123' }),
    ).toThrow(/GOOGLE_MAPS_API_KEY: is a Google API key/);
    expect(() =>
      validateEnv({ ...base, MAPS_PROVIDER: 'google', GOOGLE_MAPS_API_KEY: 'not-a-key-123' }),
    ).not.toThrow(/not-a-key-123/);
    // Allowed in production (the other production checks are not about maps).
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        MAPS_PROVIDER: 'google',
        GOOGLE_MAPS_API_KEY: key,
      }),
    ).not.toThrow(/MAPS_PROVIDER|GOOGLE_MAPS_API_KEY/);
    // A key with the estimate is fine (kept for a later switch).
    expect(validateEnv({ ...base, GOOGLE_MAPS_API_KEY: key }).MAPS_PROVIDER).toBe('estimate');
    expect(() => validateEnv({ ...base, MAPS_PROVIDER: 'mapbox' })).toThrow(/MAPS_PROVIDER/);
  });

  it('needs a long metrics token in production; an empty one counts as unset', () => {
    const prod = { ...base, NODE_ENV: 'production' };
    const issues = (env: Record<string, string>) => {
      try {
        validateEnv(env);
        return '';
      } catch (e) {
        return String(e);
      }
    };
    expect(validateEnv({ ...base, METRICS_TOKEN: '' }).METRICS_TOKEN).toBeUndefined();
    expect(() => validateEnv({ ...base, METRICS_TOKEN: 'short' })).toThrow(/METRICS_TOKEN/);
    expect(validateEnv({ ...base, METRICS_TOKEN: 'm'.repeat(32) }).METRICS_TOKEN).toBe(
      'm'.repeat(32),
    );
    expect(issues(prod)).toMatch(/METRICS_TOKEN/);
    expect(issues({ ...prod, METRICS_TOKEN: '' })).toMatch(/METRICS_TOKEN/);
    expect(issues({ ...prod, METRICS_TOKEN: 'm'.repeat(32) })).not.toMatch(/METRICS_TOKEN/);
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
