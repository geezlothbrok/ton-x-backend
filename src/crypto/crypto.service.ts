import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { Global, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';

/**
 * The server's secrets in one place.
 *  - hash(): codes and tokens are stored as HMAC-SHA256 with a server key, so a copy of the
 *    database alone is not enough to try every 6-digit code.
 *  - encrypt()/decrypt(): AES-256-GCM for secrets the server must read back (authenticator
 *    apps). Layout: 12-byte IV, 16-byte tag, ciphertext.
 */
@Injectable()
export class CryptoService {
  private readonly hashKey: Buffer;
  private readonly encryptionKey: Buffer;

  constructor(config: ConfigService<Env, true>) {
    this.hashKey = Buffer.from(config.get('AUTH_HASH_SECRET', { infer: true }), 'utf8');
    this.encryptionKey = Buffer.from(config.get('AUTH_ENCRYPTION_KEY', { infer: true }), 'base64');
  }

  /** A random, URL-safe token (32 bytes = 256 bits by default). */
  token(bytes = 32): string {
    return randomBytes(bytes).toString('base64url');
  }

  /** A random 6-digit code, every value equally likely. */
  code(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, '0');
  }

  /** `purpose` keeps hashes of different things apart ("refresh", "phone-code"…). */
  hash(purpose: string, value: string): string {
    return createHmac('sha256', this.hashKey).update(`${purpose}\0${value}`).digest('hex');
  }

  /** Compares two hex hashes in constant time. */
  same(a: string, b: string): boolean {
    const x = Buffer.from(a, 'hex');
    const y = Buffer.from(b, 'hex');
    return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
  }

  /** Returns a plain Uint8Array, the type Prisma stores in a Bytes column. */
  encrypt(plain: Buffer): Uint8Array<ArrayBuffer> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return new Uint8Array(Buffer.concat([iv, cipher.getAuthTag(), body]));
  }

  decrypt(sealed: Uint8Array): Buffer {
    const data = Buffer.from(sealed);
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
  }
}

@Global()
@Module({ providers: [CryptoService], exports: [CryptoService] })
export class CryptoModule {}
