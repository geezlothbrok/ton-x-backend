import { readFileSync } from 'node:fs';
import { openApiJson } from '../src/cli/openapi.js';

type Op = {
  responses: Record<string, { content?: unknown }>;
  security?: unknown[];
  requestBody?: unknown;
};

/** The API description the apps' types are generated from (D-046). */
describe('API description (openapi.json)', () => {
  let doc: { paths: Record<string, Record<string, Op>> };
  let json: string;

  beforeAll(async () => {
    json = await openApiJson();
    doc = JSON.parse(json) as typeof doc;
  });

  it('is committed and up to date (run `pnpm openapi` after changing a route)', () => {
    expect(readFileSync('openapi.json', 'utf8')).toBe(json);
  });

  it('documents the success answer of every route', () => {
    const missing: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        const ok = Object.entries(op.responses).filter(([code]) => code.startsWith('2'));
        if (!ok.some(([, r]) => r.content)) missing.push(`${method.toUpperCase()} ${path}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('describes the body of every route that takes one', () => {
    const missing: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        const takesBody = ['post', 'put', 'patch'].includes(method);
        const bodyless =
          /\/(logout|approve|decline|turn-off|turn-on|welcomed|retry|offline|accept|skip|take|drop|unlock-pin|uploaded|loading-done|cash-paid|tracking-link|receipt-link|received|remind|remind-late|close|open|hide|show|submit|pause|resume|read|opened)$/.test(
            path,
          );
        if (takesBody && !bodyless && !op.requestBody)
          missing.push(`${method.toUpperCase()} ${path}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
