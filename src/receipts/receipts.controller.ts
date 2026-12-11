import { Controller, Get, Header, HttpCode, Param, Post, StreamableFile } from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ReceiptsService } from './receipts.service.js';

export const receiptLinkView = z.object({
  /** Under the API prefix: `/receipts/<token>`. */
  path: z.string(),
  fileName: z.string(),
  expiresAt: z.string(),
});

/** "Download PDF" on the customer's receipt (CReceipt). */
@ApiTags('trips')
@AppAuth('customer')
@Controller({ path: 'trips/:id/receipt-link', version: '1' })
export class ReceiptLinkController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Post()
  @HttpCode(200)
  @ApiOperation({
    summary: 'A 5-minute link to the trip’s receipt PDF, for the phone’s browser',
    description:
      'Paid trips and trips the customer cancelled. Totals only (D-078). The link needs no sign-in, so it is short-lived and made only for the signed-in customer’s own trip.',
  })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`NOT_FINISHED` (not paid or cancelled yet)' })
  @Returns(receiptLinkView)
  link(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
  ): Promise<z.infer<typeof receiptLinkView>> {
    return this.receipts.link(auth.userId, id);
  }
}

/** The receipt PDF itself: no sign-in, found by the link's signed token. */
@ApiTags('receipts')
@Controller({ path: 'receipts', version: '1' })
export class ReceiptPdfController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Get(':token')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Robots-Tag', 'noindex')
  @ApiOperation({ summary: 'The receipt PDF (from a receipt link; no sign-in)' })
  @ApiProduces('application/pdf')
  @ApiResponse({
    status: 200,
    description: 'The PDF (A4, one page)',
    content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({
    status: 410,
    description: '`LINK_ENDED` (older than 5 minutes, or not a real link)',
  })
  @ApiResponse({
    status: 429,
    description: '`TOO_MANY_REQUESTS` with `retryAfter` (30 a minute per address)',
  })
  async pdf(@Param('token') token: string, @Client() client: ClientInfo): Promise<StreamableFile> {
    const { file, fileName } = await this.receipts.pdf(token, client.ip);
    return new StreamableFile(file, {
      type: 'application/pdf',
      disposition: `inline; filename="${fileName}"`,
      length: file.length,
    });
  }
}
