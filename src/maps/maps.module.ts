import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../config/env.js';
import { REDIS } from '../redis/redis.module.js';
import { GoogleMapsClient, GooglePlacesProvider, GoogleRoutingProvider } from './google.js';
import { EstimateRoutingProvider, RoutingProvider } from './routing.js';
import { PlacesProvider, SeedPlacesProvider } from './places.js';
import { OfferRoads } from './offer-road.js';
import { RoadLines } from './road-lines.js';

/** One client for both providers, so a pause after a Google failure covers both. */
const GOOGLE_CLIENT = Symbol('GOOGLE_MAPS_CLIENT');

/**
 * Maps providers, chosen by MAPS_PROVIDER: `google` (Routes API and Places API (New)), or
 * the development stand-ins `estimate`, which the environment check refuses in production.
 */
@Global()
@Module({
  providers: [
    {
      provide: GOOGLE_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const key = config.get('GOOGLE_MAPS_API_KEY', { infer: true });
        return config.get('MAPS_PROVIDER', { infer: true }) === 'google' && key
          ? new GoogleMapsClient(key)
          : null;
      },
    },
    {
      provide: RoutingProvider,
      inject: [ConfigService, GOOGLE_CLIENT],
      useFactory: (config: ConfigService<Env, true>, google: GoogleMapsClient | null) => {
        const provider = config.get('MAPS_PROVIDER', { infer: true });
        if (provider === 'estimate') return new EstimateRoutingProvider();
        if (provider === 'google' && google) return new GoogleRoutingProvider(google);
        throw new Error(`Unknown MAPS_PROVIDER ${String(provider)}`);
      },
    },
    {
      provide: PlacesProvider,
      inject: [ConfigService, GOOGLE_CLIENT, REDIS],
      useFactory: (
        config: ConfigService<Env, true>,
        google: GoogleMapsClient | null,
        redis: Redis,
      ) => {
        const provider = config.get('MAPS_PROVIDER', { infer: true });
        if (provider === 'estimate') return new SeedPlacesProvider();
        if (provider === 'google' && google) return new GooglePlacesProvider(google, redis);
        throw new Error(`Unknown MAPS_PROVIDER ${String(provider)}`);
      },
    },
    {
      // Road lines for the trip maps (D-076), cached in Redis.
      provide: RoadLines,
      inject: [RoutingProvider, REDIS],
      useFactory: (routing: RoutingProvider, redis: Redis) => new RoadLines(routing, redis),
    },
    {
      // The road to the pickup on a load offer (D-079), cached in Redis per offer.
      provide: OfferRoads,
      inject: [RoutingProvider, REDIS],
      useFactory: (routing: RoutingProvider, redis: Redis) => new OfferRoads(routing, redis),
    },
  ],
  exports: [RoutingProvider, PlacesProvider, RoadLines, OfferRoads],
})
export class MapsModule {}
