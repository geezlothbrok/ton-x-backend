import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Env } from '../config/env.js';
import { HealthResponseDto, ReadinessResponseDto } from './health.dto.js';
import { HealthService } from './health.service.js';

/**
 * Two probes, as hosting platforms expect:
 *  - GET /health        liveness: the process is up (never touches the database)
 *  - GET /health/ready  readiness: PostgreSQL, PostGIS and Redis all answer
 */
@ApiTags('health')
@Controller({ path: 'health', version: '1' })
export class HealthController {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly health: HealthService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Liveness check' })
  @ApiOkResponse({ type: HealthResponseDto })
  check(): HealthResponseDto {
    return {
      status: 'ok',
      service: 'tonx-api',
      version: this.config.get('APP_VERSION', { infer: true }),
      time: new Date().toISOString(),
    };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness check: database, PostGIS and Redis' })
  @ApiOkResponse({ type: ReadinessResponseDto })
  @ApiServiceUnavailableResponse({ type: ReadinessResponseDto })
  async ready(): Promise<ReadinessResponseDto> {
    const { ok, checks } = await this.health.readiness();
    if (!ok) throw new ServiceUnavailableException({ status: 'unavailable', checks });
    return { status: 'ok', checks };
  }
}
