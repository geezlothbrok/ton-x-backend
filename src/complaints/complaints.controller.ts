import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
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
import { BlocksService } from './blocks.service.js';
import { ComplaintPhotosService } from './complaint-photos.service.js';
import { ComplaintsService } from './complaints.service.js';
import {
  blockBody,
  blockRow,
  createComplaintBody,
  personMessageBody,
  phoneCategory,
  phoneComplaint,
  photoLinkBody,
  reportBody,
  uploadLink,
  type CreateComplaintBody,
  type PersonMessageBody,
} from './complaints.schemas.js';
import { ReviewsService } from './reviews.service.js';

type Ok = z.infer<typeof okResult>;
type PhoneComplaint = z.infer<typeof phoneComplaint>;

const owner = (auth: AppAuthContext) => ({ userId: auth.userId, app: auth.app });
const PHOTOS_NOTE =
  'Photos are named here (`{ id, sha256, bytes, takenAt }`); the app then asks for each photo’s upload link (`POST /complaints/{id}/photos/link`), PUTs the file there and says `…/uploaded`. `photoCount` counts the photos named.';

/** Complaints in the customer and driver apps (Spec §19 C–D, D-018, D-060). */
@ApiTags('complaints')
@AppAuth('customer', 'driver')
@Controller({ path: 'complaints', version: '1' })
export class ComplaintsController {
  constructor(
    private readonly complaints: ComplaintsService,
    private readonly photos: ComplaintPhotosService,
  ) {}

  @Get('categories')
  @ApiOperation({ summary: 'What people can complain about in this app (managed by admins)' })
  @Returns(z.array(phoneCategory))
  categories(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof phoneCategory>[]> {
    return this.complaints.categories(auth.app);
  }

  @Get()
  @ApiOperation({ summary: 'This person’s own complaints from this app, last changed first' })
  @Returns(z.array(phoneComplaint))
  list(@CurrentApp() auth: AppAuthContext): Promise<PhoneComplaint[]> {
    return this.complaints.list(owner(auth));
  }

  @Post()
  @ApiOperation({
    summary: 'Report a problem (CReport); the first status is `submitted`',
    description: `The category must be one this app offers. \`tripId\` must be a trip the person was on; the complaint is then about the other person on it. ${PHOTOS_NOTE}`,
  })
  @ApiBody({ schema: apiSchema(createComplaintBody) })
  @ApiResponse({ status: 422, description: '`UNKNOWN_CATEGORY`, `UNKNOWN_TRIP`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS` (5 an hour)' })
  @Returns(phoneComplaint, 201)
  create(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(createComplaintBody)) body: CreateComplaintBody,
    @Client() client: ClientInfo,
  ): Promise<PhoneComplaint> {
    return this.complaints.create(owner(auth), body, client);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One of this person’s complaints (anyone else’s is not found)' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @Returns(phoneComplaint)
  one(@CurrentApp() auth: AppAuthContext, @Param('id') id: string): Promise<PhoneComplaint> {
    return this.complaints.one(owner(auth), id);
  }

  @Post(':id/messages')
  @ApiOperation({
    summary: 'A message and/or photos; answering a request for information moves it back to review',
    description: PHOTOS_NOTE,
  })
  @ApiBody({ schema: apiSchema(personMessageBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`CLOSED`' })
  @ApiResponse({ status: 422, description: '`TEXT_NEEDED`, `PHOTO_ID_USED`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS`' })
  @Returns(phoneComplaint, 201)
  message(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Body(new ZodPipe(personMessageBody)) body: PersonMessageBody,
  ): Promise<PhoneComplaint> {
    return this.complaints.message(owner(auth), id, body);
  }

  @Post(':id/close')
  @HttpCode(200)
  @ApiOperation({ summary: '"Close request"' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`CLOSED`' })
  @Returns(phoneComplaint)
  close(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Client() client: ClientInfo,
  ): Promise<PhoneComplaint> {
    return this.complaints.close(owner(auth), id, client);
  }

  @Post(':id/photos/link')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Where to send a photo the complaint or a message named (PUT the file there)',
    description:
      'The link is on this API (a path starting with "/"), works for 30 minutes and only for the file with the fingerprint that was named.',
  })
  @ApiBody({ schema: apiSchema(photoLinkBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 422, description: '`PHOTO_CHANGED`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_UPLOADS`' })
  @Returns(uploadLink)
  link(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Body(new ZodPipe(photoLinkBody)) body: z.infer<typeof photoLinkBody>,
  ): Promise<z.infer<typeof uploadLink>> {
    return this.photos.link(owner(auth), id, body);
  }

  @Post(':id/photos/:photoId/uploaded')
  @HttpCode(200)
  @ApiOperation({ summary: 'The photo was sent; the server checked its fingerprint' })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`NOT_UPLOADED`' })
  @Returns(okResult)
  async uploaded(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Param('photoId') photoId: string,
  ): Promise<Ok> {
    await this.photos.confirm(owner(auth), id, photoId);
    return { ok: true };
  }
}

/** The file of a complaint photo, sent to the link the app was given. */
@ApiTags('complaints')
@Controller({ path: 'complaint-photos', version: '1' })
export class ComplaintPhotoController {
  constructor(private readonly photos: ComplaintPhotosService) {}

  @Put(':id')
  @HttpCode(200)
  @ApiOperation({
    summary: 'A complaint photo, by its upload link (no session: the link is signed)',
    description: `JPEG or PNG, at most ${MAX_PHOTO_BYTES / 1024 / 1024} MB, with the fingerprint that was named.`,
  })
  @ApiHeader({ name: 'X-Upload-Token', required: true })
  @ApiConsumes('image/jpeg', 'image/png')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 403, description: '`LINK_ENDED`' })
  @ApiResponse({ status: 413, description: '`PHOTO_TOO_LARGE`' })
  @ApiResponse({ status: 415, description: '`PHOTO_TYPE`' })
  @ApiResponse({ status: 422, description: '`NOT_A_PHOTO`, `PHOTO_CHANGED`' })
  @Returns(okResult)
  async put(
    @Param('id') id: string,
    @Headers('x-upload-token') token: string | undefined,
    @Req() req: Request,
  ): Promise<Ok> {
    await this.photos.checkLink(id, token);
    await this.photos.upload(id, await readPhoto(req));
    return { ok: true };
  }
}

/** Blocking after a trip (Spec §19 F, D-018): a customer blocks a driver, a driver a customer. */
@ApiTags('safety')
@AppAuth('customer', 'driver')
@Controller({ path: 'blocks', version: '1' })
export class BlocksController {
  constructor(private readonly blocks: BlocksService) {}

  @Get()
  @ApiOperation({ summary: 'People this person blocked (Safety → Blocked), newest first' })
  @Returns(z.array(blockRow))
  list(@CurrentApp() auth: AppAuthContext): Promise<z.infer<typeof blockRow>[]> {
    return this.blocks.list(owner(auth));
  }

  @Post()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Block someone this person had a trip with',
    description:
      'Dispatch never matches the two again and chat between them is closed. The other person is not told; a trip under way is not cancelled. Blocking again is fine.',
  })
  @ApiBody({ schema: apiSchema(blockBody) })
  @ApiResponse({ status: 422, description: '`CANNOT_BLOCK_SELF`, `NO_TRIP_TOGETHER`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS` (30 block changes an hour)' })
  @Returns(okResult)
  block(
    @CurrentApp() auth: AppAuthContext,
    @Body(new ZodPipe(blockBody)) body: z.infer<typeof blockBody>,
    @Client() client: ClientInfo,
  ): Promise<Ok> {
    return this.blocks.block(owner(auth), body.userId, client);
  }

  @Delete(':userId')
  @ApiOperation({ summary: 'Unblock (the record is kept)' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS` (30 block changes an hour)' })
  @Returns(okResult)
  unblock(
    @CurrentApp() auth: AppAuthContext,
    @Param('userId', new ZodPipe(z.uuid())) userId: string,
    @Client() client: ClientInfo,
  ): Promise<Ok> {
    return this.blocks.unblock(owner(auth), userId, client);
  }
}

/** "Report this review" (Spec §19 B, D-021). */
@ApiTags('safety')
@AppAuth('customer', 'driver')
@Controller({ path: 'reviews', version: '1' })
export class ReviewReportsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Post(':id/reports')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Report a review shown in the app; it stays up until a moderator decides',
    description:
      'The review id is the rating id the trip’s driver page gives (`driver.review.id`).',
  })
  @ApiBody({ schema: apiSchema(reportBody) })
  @ApiResponse({ status: 404, description: '`NOT_FOUND`' })
  @ApiResponse({ status: 409, description: '`ALREADY_REPORTED`' })
  @ApiResponse({ status: 422, description: '`OWN_REVIEW`' })
  @ApiResponse({ status: 429, description: '`TOO_MANY_REQUESTS`' })
  @Returns(okResult)
  report(
    @CurrentApp() auth: AppAuthContext,
    @Param('id') id: string,
    @Body(new ZodPipe(reportBody)) body: z.infer<typeof reportBody>,
    @Client() client: ClientInfo,
  ): Promise<Ok> {
    return this.reviews.report(owner(auth), id, body.reason, client);
  }
}
