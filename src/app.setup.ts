import { type INestApplication, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import helmet from 'helmet';
import { requestIdMiddleware } from './common/client-info.js';
import type { Env } from './config/env.js';

export const API_GLOBAL_PREFIX = 'api';
export const API_DEFAULT_VERSION = '1';

/**
 * Applies the HTTP setup shared by the real server (main.ts) and the e2e tests, so tests
 * exercise exactly the same prefix, versioning and security headers as production.
 */
/** Where routes are served: /api/v1/... Needed before the API description is built. */
export function applyRouting(app: INestApplication): void {
  app.setGlobalPrefix(API_GLOBAL_PREFIX);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: API_DEFAULT_VERSION });
}

/**
 * The OpenAPI description of every route. The same document is served at /api/v1/docs-json
 * and committed as openapi.json, from which the apps' types are generated (@tonx/api-client).
 * The version is left out so the file only changes when the routes change.
 */
export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  return SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('TON X API')
      .setDescription('REST API for the TON X customer app, driver app and admin dashboard.')
      .setVersion('1')
      .addBearerAuth()
      .addCookieAuth('tonx_admin')
      .build(),
    // "AdminCustomers_list" rather than "AdminCustomersController_list_v1": the generated
    // type names in @tonx/api-client come from these.
    {
      operationIdFactory: (controller, method) =>
        `${controller.replace(/Controller$/, '')}_${method}`,
    },
  );
}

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

  applyRouting(app);

  app.enableShutdownHooks();

  const swaggerSetting = config.get('SWAGGER_ENABLED', { infer: true });
  const swaggerEnabled = swaggerSetting ?? config.get('NODE_ENV', { infer: true }) !== 'production';
  if (swaggerEnabled) {
    const document = buildOpenApiDocument(app);
    // UI: /api/v1/docs · JSON: /api/v1/docs-json (also written to openapi.json, D-046)
    SwaggerModule.setup(`${API_GLOBAL_PREFIX}/v${API_DEFAULT_VERSION}/docs`, app, document, {
      jsonDocumentUrl: `${API_GLOBAL_PREFIX}/v${API_DEFAULT_VERSION}/docs-json`,
    });
  }
}
