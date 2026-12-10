import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { EstimateRoutingProvider, RoutingProvider } from './routing.js';
import { PlacesProvider, SeedPlacesProvider } from './places.js';

/**
 * Maps providers, chosen by MAPS_PROVIDER. Only the development stand-ins exist until the
 * Google Maps Platform key exists (D-049); the environment check refuses them in production.
 */
@Global()
@Module({
  providers: [
    {
      provide: RoutingProvider,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const provider = config.get('MAPS_PROVIDER', { infer: true });
        if (provider === 'estimate') return new EstimateRoutingProvider();
        throw new Error(`Unknown MAPS_PROVIDER ${String(provider)}`);
      },
    },
    {
      provide: PlacesProvider,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const provider = config.get('MAPS_PROVIDER', { infer: true });
        if (provider === 'estimate') return new SeedPlacesProvider();
        throw new Error(`Unknown MAPS_PROVIDER ${String(provider)}`);
      },
    },
  ],
  exports: [RoutingProvider, PlacesProvider],
})
export class MapsModule {}
