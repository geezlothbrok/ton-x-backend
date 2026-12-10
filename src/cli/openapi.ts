/**
 * Writes the API description to openapi.json (D-046), without connecting to the database,
 * Redis or storage: Nest's preview mode reads the routes but starts nothing.
 *
 *   pnpm openapi          write openapi.json
 *   pnpm openapi --check  fail if openapi.json is out of date (used by the tests)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { applyRouting, buildOpenApiDocument } from '../app.setup.js';

export async function openApiJson(): Promise<string> {
  const app = await NestFactory.create(AppModule, { preview: true, logger: false });
  applyRouting(app);
  const json = `${JSON.stringify(buildOpenApiDocument(app), null, 2)}\n`;
  await app.close();
  return json;
}

const isMain = process.argv[1] && resolve(process.argv[1]).endsWith('cli/openapi.js');
if (isMain) {
  const file = resolve('openapi.json');
  const json = await openApiJson();
  if (process.argv.includes('--check')) {
    let current = '';
    try {
      current = readFileSync(file, 'utf8');
    } catch {
      // Missing counts as out of date.
    }
    if (current !== json) {
      console.error('openapi.json is out of date: run `pnpm openapi` and commit it.');
      process.exit(1);
    }
  } else {
    writeFileSync(file, json);
    console.log(`Wrote ${file}`);
  }
}
