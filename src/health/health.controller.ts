import { Controller, Get } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Env } from '../config/env.js';
import { HealthResponseDto } from './health.dto.js';

/**
 * Liveness check: "is the API process up?". Readiness checks for PostgreSQL and Redis are
 * added in Phase 3 when the database and cache clients are wired in.
 */
@ApiTags('health')
@Controller({ path: 'health', version: '1' })
export class HealthController {
  constructor(private readonly config: ConfigService<Env, true>) {}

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
}
