import { describe, expect, it } from 'vitest';
import { pathPattern, requestLine } from './request-log.js';

describe('pathPattern', () => {
  it('uses the matched route', () => {
    expect(
      pathPattern({
        baseUrl: '',
        path: '/api/v1/trips/TX-20501',
        route: { path: '/api/v1/trips/:id' },
      }),
    ).toBe('/api/v1/trips/:id');
  });

  it('hides anything that could name a person, a trip or a token when nothing matched', () => {
    expect(pathPattern({ baseUrl: '', path: '/api/v1/trips/TX-20501/load-photos' })).toBe(
      '/api/:x/trips/:x/load-photos',
    );
    expect(pathPattern({ baseUrl: '', path: '/api/v1/receipts/eyJ1IjoiYSJ9.abcdef0123' })).toBe(
      '/api/:x/receipts/:x',
    );
    expect(pathPattern({ baseUrl: '', path: '/track/+233245550111' })).toBe('/track/:x');
    expect(pathPattern({ baseUrl: '', path: '/api/v1/admin/bookings' })).toBe(
      '/api/:x/admin/bookings',
    );
  });
});

describe('requestLine', () => {
  it('reads as one short line', () => {
    expect(requestLine('POST', '/api/v1/bookings', 201, 41.6, 'abc-123')).toBe(
      'POST /api/v1/bookings 201 42ms id=abc-123',
    );
    expect(requestLine('GET', '/x', 404, 3, undefined)).toBe('GET /x 404 3ms');
  });
});
