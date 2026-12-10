import { Body, Controller, Get, HttpCode, Param, Post, Put, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { AppAuth, CurrentApp } from '../auth/app-auth.guard.js';
import type { AppAuthContext } from '../auth/auth.types.js';
import { apiSchema, okResult, Returns } from '../common/api-schema.js';
import { Client, type ClientInfo } from '../common/client-info.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { MAX_PHOTO_BYTES, readPhoto } from '../storage/photo.js';
import { DriverPapersService } from './driver-papers.service.js';
import { FILE_KINDS, type FileKindName } from './papers.js';
import { registrationBody, resendBody, type RegistrationBody } from './registration.schemas.js';
import { RegistrationService } from './registration.service.js';
import {
  driverPapers,
  driverTrucks,
  registrationStatus,
  uploadResult,
} from './registration.views.js';

const pending = z.object({ approval: z.literal('pending') });

/** Driver registration, papers and trucks in the driver app (D-023, D-045). */
@ApiTags('driver registration')
@AppAuth('driver')
@Controller({ path: 'drivers/me', version: '1' })
export class RegistrationController {
  constructor(
    private readonly registration: RegistrationService,
    private readonly papers: DriverPapersService,
  ) {}

  @Put('documents/:document')
  @ApiOperation({
    summary: 'Send one photo of a paper or the truck',
    description: `The body is the photo itself (JPEG or PNG, at most ${MAX_PHOTO_BYTES / 1024 / 1024} MB), checked by its bytes. Sending the same paper again replaces the last photo. While registering, any photo; after a send-back, only the papers asked for.`,
  })
  @ApiParam({ name: 'document', enum: FILE_KINDS })
  @ApiConsumes('image/jpeg', 'image/png')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 409, description: '`NOT_ASKED`, `PAPERS_LOCKED`' })
  @ApiResponse({ status: 413, description: '`PHOTO_TOO_LARGE`' })
  @ApiResponse({ status: 415, description: '`PHOTO_TYPE`' })
  @ApiResponse({ status: 422, description: '`NOT_A_PHOTO`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_UPLOADS`' })
  @Returns(uploadResult)
  async upload(
    @CurrentApp() auth: AppAuthContext,
    @Param('document', new ZodPipe(z.enum(FILE_KINDS))) document: FileKindName,
    @Req() req: Request,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof uploadResult>> {
    await this.registration.beforeUpload(auth.userId, document);
    const photo = await readPhoto(req);
    return this.registration.uploadPhoto(auth.userId, document, photo, client);
  }

  @Post('registration')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Send for approval',
    description: 'Needs all ten photos first. The plate must not belong to a truck in use.',
  })
  @ApiBody({ schema: apiSchema(registrationBody) })
  @Returns(pending)
  @ApiResponse({ status: 409, description: '`ALREADY_SENT`, `PLATE_TAKEN`' })
  @ApiResponse({
    status: 422,
    description: '`PAPERS_MISSING`, `AGREEMENT_NEEDED`, `UNKNOWN_TRUCK_TYPE`',
  })
  submit(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(registrationBody)) body: RegistrationBody,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof pending>> {
    return this.registration.submit(auth.userId, body, client);
  }

  @Get('registration/status')
  @ApiOperation({ summary: 'Approval, the checks, and what to fix if it was sent back' })
  @Returns(registrationStatus)
  status(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof registrationStatus>> {
    return this.registration.status(auth.userId);
  }

  @Post('registration/resend')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Send again after fixing the papers asked for',
    description: 'Each paper asked for needs at least one new photo since it was sent back.',
  })
  @ApiBody({ schema: apiSchema(resendBody) })
  @Returns(pending)
  @ApiResponse({ status: 409, description: '`NOT_SENT_BACK`' })
  @ApiResponse({ status: 422, description: '`PAPERS_MISSING`' })
  resend(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(resendBody)) body: z.infer<typeof resendBody>,
    @Client() client: ClientInfo,
  ): Promise<z.infer<typeof pending>> {
    return this.registration.resend(auth.userId, body.papers, client);
  }

  @Post('welcomed')
  @HttpCode(200)
  @ApiOperation({ summary: 'The driver has seen "You are approved"' })
  @ApiResponse({ status: 409, description: '`NOT_APPROVED`' })
  @Returns(okResult)
  welcomed(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof okResult>> {
    return this.registration.welcomed(auth.userId);
  }

  @Get('documents')
  @ApiOperation({ summary: 'My papers with their end dates, soonest first' })
  @Returns(driverPapers)
  documents(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof driverPapers>> {
    return this.papers.papers(auth.userId);
  }

  @Get('trucks')
  @ApiOperation({ summary: 'My truck' })
  @Returns(driverTrucks)
  trucks(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof driverTrucks>> {
    return this.papers.trucks(auth.userId);
  }
}
