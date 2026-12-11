import type { Server } from 'node:http';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { draining } from './common/draining.js';
import type { Env } from './config/env.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  configureApp(app);

  const config = app.get<ConfigService<Env, true>>(ConfigService);
  const port = config.get('PORT', { infer: true });
  await app.listen(port);

  // Longer than a load balancer's idle timeout (often 60 s), so it never reuses a
  // connection this side has just closed; a request that takes over 30 s is cut (D-061).
  const server = app.getHttpServer() as Server;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  // Shutdown (D-061): report "draining" so traffic moves away, then stop taking requests,
  // let the workers finish their jobs, and close the database last.
  const drainMs = config.get('SHUTDOWN_DRAIN_MS', { infer: true });
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    draining.on = true;
    Logger.log(`${signal}: draining for ${drainMs} ms, then stopping`, 'Bootstrap');
    setTimeout(() => {
      app
        .close()
        .then(() => process.exit(0))
        .catch((e: Error) => {
          Logger.error(`Shutdown failed: ${e.message}`, 'Bootstrap');
          process.exit(1);
        });
    }, drainMs);
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));

  Logger.log(
    `TON X API listening on http://localhost:${port}/api/v1 (${config.get('APP_ROLE', { infer: true })})`,
    'Bootstrap',
  );
}

await bootstrap();
