import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';

/** How long a link to a private file works. */
export const LINK_SECONDS = 300;

/**
 * Links are signed as of the start of the current minute, so a screen that asks again every
 * second gets the same link (a new one each time made the picture reload and never show).
 * The extra minute keeps every link working for at least LINK_SECONDS from when it is given.
 */
const LINK_STEP_SECONDS = 60;

/**
 * Private file storage over the Amazon S3 protocol (SeaweedFS locally, D-045). Nothing in
 * the bucket is public: the API writes files after checking them, and staff open them
 * through links that stop working after LINK_SECONDS.
 */
@Injectable()
export class StorageService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(StorageService.name);
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly createBucket: boolean;

  constructor(config: ConfigService<Env, true>) {
    this.bucket = config.get('STORAGE_BUCKET', { infer: true });
    this.createBucket = config.get('STORAGE_CREATE_BUCKET', { infer: true });
    this.s3 = new S3Client({
      endpoint: config.get('STORAGE_ENDPOINT', { infer: true }),
      region: config.get('STORAGE_REGION', { infer: true }),
      forcePathStyle: config.get('STORAGE_FORCE_PATH_STYLE', { infer: true }),
      credentials: {
        accessKeyId: config.get('STORAGE_ACCESS_KEY', { infer: true }),
        secretAccessKey: config.get('STORAGE_SECRET_KEY', { infer: true }),
      },
      // Newer SDKs add CRC checksums that not every S3-compatible service accepts; send
      // them only where the protocol requires them.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 3,
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.createBucket) return;
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      try {
        await this.s3.send(new CreateBucketCommand({ Bucket: this.bucket }));
        this.logger.log(`Created the storage bucket "${this.bucket}" (development)`);
      } catch (err) {
        // Another process (a parallel test file) created it first.
        const name = (err as Error).name;
        if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw err;
      }
    }
  }

  onApplicationShutdown(): void {
    this.s3.destroy();
  }

  /** For the readiness check. */
  async ping(): Promise<void> {
    await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: body.byteLength,
      }),
    );
  }

  /** A link that opens the file for at least LINK_SECONDS, shown in the browser, never cached. */
  async link(key: string): Promise<string> {
    const step = LINK_STEP_SECONDS * 1000;
    const signingDate = new Date(Math.floor(Date.now() / step) * step);
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: 'inline',
        ResponseCacheControl: 'private, no-store',
      }),
      { expiresIn: LINK_SECONDS + LINK_STEP_SECONDS, signingDate },
    );
  }

  /** The file's bytes (tests and checks; staff use `link`). */
  async read(key: string): Promise<Uint8Array> {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return res.Body!.transformToByteArray();
  }

  /**
   * The stored files under `prefix`, a page (up to 1,000) at a time, with when each was
   * written (for the leftover clean-up, D-102).
   */
  async *list(prefix: string): AsyncGenerator<{ key: string; writtenAt: Date }[]> {
    let token: string | undefined;
    do {
      const res = await this.s3.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      yield (res.Contents ?? []).flatMap((o) =>
        o.Key && o.LastModified ? [{ key: o.Key, writtenAt: o.LastModified }] : [],
      );
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
  }

  /**
   * Deletes files after the database change that dropped them has been saved. A failure is
   * logged and never undoes that change; the daily clean-up removes what is left (D-102).
   */
  async removeQuietly(keys: string[]): Promise<void> {
    await Promise.all(
      keys.map((Key) =>
        this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key })).catch((err: Error) => {
          this.logger.warn(`Could not delete a stored file (${err.name}); it is left over`);
        }),
      ),
    );
  }
}
