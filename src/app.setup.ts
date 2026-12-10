import { type INestApplication, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { requestIdMiddleware } from './common/client-info.js';
import type { Env } from './config/env.js';

export const API_GLOBAL_PREFIX = 'api';
export const API_DEFAULT_VERSION = '1';

/**
 * Applies the HTTP setup shared by the real server (main.ts) and the e2e tests, so tests
 * exercise exactly the same prefix, versioning and security headers as production.
 */
export function configureApp(app: INestApplication): void {
  const config = app.get<ConfigService<Env, true>>(ConfigService);

  (app as unknown as NestExpressApplication).set(
    'trust proxy',
    config.get('TRUST_PROXY', { infer: true }),
  );
  app.use(requestIdMiddleware);
  app.use(helmet());
  app.enableCors({
    origin: config.get('CORS_ORIGINS', { infer: true }),
    credentials: true,
  });

  // Routes are served at /api/v1/...
  app.setGlobalPrefix(API_GLOBAL_PREFIX);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: API_DEFAULT_VERSION });

  app.enableShutdownHooks();

  const swaggerSetting = config.get('SWAGGER_ENABLED', { infer: true });
  const swaggerEnabled = swaggerSetting ?? config.get('NODE_ENV', { infer: true }) !== 'production';
  if (swaggerEnabled) {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle('TON X API')
        .setDescription('REST API for the TON X customer app, driver app and admin dashboard.')
        .setVersion(config.get('APP_VERSION', { infer: true }))
        .addBearerAuth()
        .build(),
    );
    // UI: /api/v1/docs · JSON (used to generate @tonx/api-client): /api/v1/docs-json
    SwaggerModule.setup(`${API_GLOBAL_PREFIX}/v${API_DEFAULT_VERSION}/docs`, app, document, {
      jsonDocumentUrl: `${API_GLOBAL_PREFIX}/v${API_DEFAULT_VERSION}/docs-json`,
    });
  }
}
