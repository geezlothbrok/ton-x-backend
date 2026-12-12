import { type INestApplication, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import helmet from 'helmet';
import { appGateMiddleware } from './gate/app-gate.middleware.js';
import { requestIdMiddleware } from './common/client-info.js';
import { requestLogMiddleware } from './common/request-log.js';
import { httpMetricsMiddleware, metricsEndpoint } from './metrics/metrics.js';
import { MetricsService } from './metrics/metrics.service.js';
import type { Env } from './config/env.js';
import { apiResponse } from './common/api-schema.js';
import { LIVE_PATH, liveEvents } from './live/live.events.js';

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
const PARAM_ORDER = ['path', 'query', 'header', 'cookie'];

/**
 * Path parameters before query ones. Nest lists a route's parameters in the order its
 * decorators ran, which differs between the TypeScript compiler (the build) and the test
 * runner's transformer, so openapi.json would depend on which one wrote it.
 */
function sortParameters(doc: OpenAPIObject): OpenAPIObject {
  for (const item of Object.values(doc.paths)) {
    for (const op of Object.values(item) as { parameters?: { in?: string }[] }[]) {
      op.parameters?.sort(
        (a, b) => PARAM_ORDER.indexOf(a.in ?? '') - PARAM_ORDER.indexOf(b.in ?? ''),
      );
    }
  }
  return doc;
}

export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const doc = SwaggerModule.createDocument(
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
  // The live channel is not REST, but its events belong in the same contract: they become
  // the `LiveEvents` type in @tonx/api-client (D-054).
  doc.components ??= {};
  doc.components.schemas ??= {};
  doc.components.schemas.LiveEvents = {
    ...apiResponse(liveEvents),
    description: `Events on the live channel: Socket.IO at ${LIVE_PATH}, WebSocket only. Each key is an event name; the server only sends.`,
  };
  return sortParameters(doc);
}

export function configureApp(app: INestApplication): void {
  const config = app.get<ConfigService<Env, true>>(ConfigService);

  (app as unknown as NestExpressApplication).set(
    'trust proxy',
    config.get('TRUST_PROXY', { infer: true }),
  );
  // Prometheus (D-115): answered first, so reading it is neither logged nor timed.
  const metrics = app.get(MetricsService);
  app.use(metricsEndpoint(config.get('METRICS_TOKEN', { infer: true }), () => metrics.refresh()));
  app.use(requestIdMiddleware);
  if (config.get('REQUEST_LOG', { infer: true }) === 'on') app.use(requestLogMiddleware());
  app.use(httpMetricsMiddleware());
  app.use(helmet());
  // Maintenance and "update needed" for the phone apps (D-094); CORS is for the admin.
  app.use(appGateMiddleware(config));
  app.enableCors({
    origin: config.get('CORS_ORIGINS', { infer: true }),
    credentials: true,
  });

  applyRouting(app);

  // Shutdown signals are handled in main.ts, which drains first (D-061).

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
