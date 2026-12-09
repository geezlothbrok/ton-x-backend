import { validateEnv } from './env.js';

const base = {
  DATABASE_URL: 'postgresql://tonx:tonx@localhost:5432/tonx',
  REDIS_URL: 'redis://localhost:6379',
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
});
