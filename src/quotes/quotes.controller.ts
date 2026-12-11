import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiError } from '../common/api-error.js';
import { apiSchema, Returns } from '../common/api-schema.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { GHANA } from '../maps/geo.js';
import { PlacesProvider, placeView } from '../maps/places.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { quoteBody, quoteView, type QuoteBody } from './quotes.schemas.js';
import { QuotesService } from './quotes.service.js';

const lat = z.coerce.number().min(GHANA.south).max(GHANA.north);
const lng = z.coerce.number().min(GHANA.west).max(GHANA.east);
const searchQuery = z.object({
  q: z.string().trim().max(80),
  lat: lat.optional(),
  lng: lng.optional(),
});
const reverseQuery = z.object({ lat, lng });
/** Place lookups per customer per minute (typing searches as it goes). */
const PLACES_PER_MIN = 60;

/** Fares for a route (CQuote). */
@ApiTags('booking')
@AppAuth('customer')
@Controller({ version: '1' })
export class QuotesController {
  constructor(
    private readonly quotes: QuotesService,
    private readonly places: PlacesProvider,
    private readonly limits: RateLimitService,
  ) {}

  @Post('quotes')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Fares for every truck type on this route',
    description:
      'Worked out on the server from the saved prices and a road route. A booking made with `quoteId` within 15 minutes keeps these prices.',
  })
  @ApiBody({ schema: apiSchema(quoteBody) })
  @ApiResponse({
    status: 422,
    description: '`SAME_PLACE` (pickup and drop-off under 50 m apart), `REGION_CLOSED`',
  })
  @ApiResponse({ status: 429, description: '`TOO_MANY_QUOTES`' })
  @Returns(quoteView)
  quote(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(quoteBody)) body: QuoteBody,
  ): Promise<z.infer<typeof quoteView>> {
    return this.quotes.quote(auth.userId, body);
  }

  @Get('places/search')
  @ApiOperation({
    summary: 'Places matching the words typed, nearest first when `lat`/`lng` are given',
  })
  @ApiQuery({ name: 'q' })
  @ApiQuery({ name: 'lat', required: false })
  @ApiQuery({ name: 'lng', required: false })
  @ApiResponse({ status: 429, description: '`TOO_MANY_SEARCHES`' })
  @Returns(z.array(placeView))
  async search(
    @CurrentApp() auth: AppAuthContext,
    @Query(new ZodPipe(searchQuery)) q: z.infer<typeof searchQuery>,
  ): Promise<z.infer<typeof placeView>[]> {
    await this.limit(auth.userId);
    if (q.q.length < 2) return [];
    const near =
      q.lat !== undefined && q.lng !== undefined
        ? { latitude: q.lat, longitude: q.lng }
        : undefined;
    const found = await this.places.search(q.q, near);
    return found.map((p) => ({ ...p, kind: 'search' as const }));
  }

  @Get('places/reverse')
  @ApiOperation({ summary: 'The address of a pin on the map' })
  @ApiQuery({ name: 'lat' })
  @ApiQuery({ name: 'lng' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_SEARCHES`' })
  @Returns(placeView)
  async reverse(
    @CurrentApp() auth: AppAuthContext,
    @Query(new ZodPipe(reverseQuery)) q: z.infer<typeof reverseQuery>,
  ): Promise<z.infer<typeof placeView>> {
    await this.limit(auth.userId);
    const at = { latitude: q.lat, longitude: q.lng };
    const place = await this.places.reverse(at);
    // Nothing known nearby: the pin itself, so the customer can still use it.
    return {
      ...(place ?? {
        id: `pin:${q.lat.toFixed(5)},${q.lng.toFixed(5)}`,
        title: 'Pinned spot',
        subtitle: `${q.lat.toFixed(5)}, ${q.lng.toFixed(5)}`,
        coord: at,
      }),
      kind: 'search' as const,
    };
  }

  private async limit(userId: string) {
    const hit = await this.limits.hit(`places:${userId}`, PLACES_PER_MIN, 60);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_SEARCHES', { retryAfter: hit.retryAfterSec });
  }
}
