import { z } from 'zod';

/** Optional text; an empty value (as left in .env) counts as unset. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);

/** All three Apple push settings are present. */
export const apnsSet = (e: {
  APNS_KEY_FILE?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
}) => !!(e.APNS_KEY_FILE && e.APNS_KEY_ID && e.APNS_TEAM_ID);

/** An app version such as 1.4.0, or empty for none. */
const appVersion = z
  .string()
  .trim()
  .regex(/^\d+(\.\d+){0,2}$/, 'is a version such as 1.4.0')
  .optional()
  .or(z.literal('').transform(() => undefined));
/** An https link, or empty for none. */
const storeUrl = z
  .url({ protocol: /^https$/ })
  .optional()
  .or(z.literal('').transform(() => undefined));

/**
 * Environment variables, validated once at startup. If anything is missing or wrong the
 * API refuses to start, with a clear message, instead of failing later at runtime.
 * Secrets are only ever read from the environment — never committed (see .env.example).
 */
export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    APP_VERSION: z.string().default(process.env.npm_package_version ?? '0.0.0'),

    /** Comma-separated list of browser origins allowed to call the API (admin dashboard). */
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:5173')
      .transform((s) =>
        s
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      ),

    /** Serve Swagger UI at /api/v1/docs. Off by default in production. */
    SWAGGER_ENABLED: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true')),

    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),

    /** Signs the apps' 15-minute access tokens (HS256). At least 32 characters, random. */
    AUTH_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
    /** Key for hashing sign-in codes and tokens before they are stored (HMAC-SHA256). */
    AUTH_HASH_SECRET: z.string().min(32, 'must be at least 32 characters'),
    /** 32 bytes, base64: encrypts staff authenticator-app secrets (AES-256-GCM). */
    AUTH_ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),

    /**
     * "Continue with Google" (D-043): the OAuth client IDs a Google ID token may be meant for
     * (its `aud`), comma-separated. The apps ask Google for tokens with the web client ID, so
     * that one is needed; the iOS client ID may be added too. Public values, not secrets.
     * Empty: Google sign-in is refused with SOCIAL_FAILED.
     */
    GOOGLE_CLIENT_IDS: z
      .string()
      .trim()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      )
      .pipe(
        z.array(
          z
            .string()
            .regex(
              /^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/,
              'are client IDs ending in .apps.googleusercontent.com',
            ),
        ),
      ),

    /**
     * How texts are sent (sign-in codes, the caller's booking text). `log` writes them to the
     * server log and never sends: development and tests only. `twilio` sends through Twilio
     * Programmable Messaging; `uellosend` through UelloSend, a Ghana gateway (D-097); each
     * with its settings below.
     */
    SMS_PROVIDER: z.enum(['log', 'twilio', 'uellosend']).default('log'),
    /**
     * D-097: the second gateway, used when SMS_PROVIDER refuses a text or does not answer.
     * `none`, or the other of `twilio` and `uellosend` (with its settings).
     */
    SMS_FALLBACK: z.enum(['none', 'twilio', 'uellosend']).default('none'),
    /** UelloSend API key (dashboard, API Keys). Sent in the request body: keep it secret. */
    UELLOSEND_API_KEY: optionalText(200),
    /** An approved UelloSend sender ID (Sender IDs page), up to 11 letters, digits, spaces. */
    UELLOSEND_SENDER_ID: z
      .string()
      .trim()
      .regex(/^(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11}$/, 'is up to 11 letters, digits and spaces')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    /** UelloSend's API address. Only tests change it. */
    UELLOSEND_API_BASE: z.url().default('https://uellosend.com'),
    /** Twilio account (Account Info on the console home page): starts with AC. */
    TWILIO_ACCOUNT_SID: z
      .string()
      .trim()
      .regex(/^AC[0-9a-f]{32}$/, 'is the Account SID (AC followed by 32 hex characters)')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    /**
     * A Twilio API key (Account, API keys & tokens), used instead of the main Auth Token so it
     * can be revoked on its own. The SID starts with SK; the secret is shown once.
     */
    TWILIO_API_KEY_SID: z
      .string()
      .trim()
      .regex(/^SK[0-9a-f]{32}$/, 'is the API key SID (SK followed by 32 hex characters)')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    TWILIO_API_KEY_SECRET: optionalText(200),
    /**
     * Who texts come from: a Twilio number in E.164 (+1…), or a sender name of up to 11
     * letters and digits (e.g. TONX) where the country and account allow it. Set this or
     * TWILIO_MESSAGING_SERVICE_SID.
     */
    TWILIO_FROM: z
      .string()
      .trim()
      .regex(
        /^(\+[1-9]\d{6,14}|(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11})$/,
        'is a number in E.164 (+1…) or a sender name of up to 11 letters and digits',
      )
      .optional()
      .or(z.literal('').transform(() => undefined)),
    /** A Twilio Messaging Service (starts with MG): picks the sender per country. */
    TWILIO_MESSAGING_SERVICE_SID: z
      .string()
      .trim()
      .regex(/^MG[0-9a-f]{32}$/, 'is the Messaging Service SID (MG followed by 32 hex characters)')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    /** Twilio's API address. Only tests change it. */
    TWILIO_API_BASE: z.url().default('https://api.twilio.com'),
    /**
     * Outside production, real texts go only to these numbers (E.164, comma-separated); texts
     * to any other number are written to the log instead. Keeps development and demo accounts
     * (made-up numbers that may belong to real people) from texting strangers.
     */
    SMS_ALLOWED_TO: z
      .string()
      .trim()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(/^\+[1-9]\d{6,14}$/, 'are numbers in E.164 (+233…)'))),

    /**
     * Road distances and place search. `estimate` is the development stand-in (straight
     * line × 1.18, the designs' place list) and is refused in production. `google` uses the
     * Google Maps Platform Routes API and Places API (New) with GOOGLE_MAPS_API_KEY.
     */
    MAPS_PROVIDER: z.enum(['estimate', 'google']).default('estimate'),
    /**
     * Google Maps Platform server key (Routes API and Places API (New) enabled). Sent only in
     * a request header, never logged. Restrict it to those two APIs (and the server's
     * address) in the Google Cloud console. Never commit it.
     */
    GOOGLE_MAPS_API_KEY: z
      .string()
      .trim()
      .regex(/^AIza[0-9A-Za-z_-]{35}$/, 'is a Google API key (AIza followed by 35 characters)')
      .optional()
      .or(z.literal('').transform(() => undefined)),

    /**
     * How push notifications are sent (D-056, D-057). `log` writes them to the server log and
     * never sends: development and tests only. `native` sends to iPhones through Apple (APNs)
     * and to Android phones through Firebase Cloud Messaging, with the settings below.
     */
    PUSH_PROVIDER: z.enum(['log', 'native']).default('log'),
    /**
     * Apple push (APNs) token key: the .p8 file from the Apple Developer account (Keys), its
     * Key ID and the Team ID. Keep the file outside the repository; never commit it.
     */
    APNS_KEY_FILE: optionalText(500),
    APNS_KEY_ID: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/, 'is the 10-character Key ID')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    APNS_TEAM_ID: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/, 'is the 10-character Team ID')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    /**
     * Which Apple push service: `sandbox` for apps built from Xcode (development), `production`
     * for TestFlight and the App Store. Defaults to production in production, else sandbox.
     */
    APNS_ENV: z
      .enum(['sandbox', 'production'])
      .optional()
      .or(z.literal('').transform(() => undefined)),
    /**
     * Firebase service account JSON (Project settings, Service accounts, Generate new private
     * key), used to send to Android phones. Keep it outside the repository; never commit it.
     */
    FCM_SERVICE_ACCOUNT_FILE: optionalText(500),

    /**
     * How email is sent (staff invites, password resets, receipts; D-100). `log`: written to
     * the server log, development only. `smtp`: any mail server that takes a user name and
     * password, such as Gmail (smtp.gmail.com with an app password) or a sending service.
     */
    EMAIL_PROVIDER: z.enum(['log', 'smtp']).default('log'),
    /** The mail server, e.g. smtp.gmail.com (a host name, not a web address). */
    SMTP_HOST: optionalText(200).pipe(
      z
        .string()
        .regex(/^[a-z0-9.-]+$/i, 'is a host name such as smtp.gmail.com, without https://')
        .optional(),
    ),
    /** 587: the connection is upgraded to TLS before signing in (required). 465: TLS at once. */
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    SMTP_USER: optionalText(200),
    /** The password or app password. Only in the server's .env; never commit it. */
    SMTP_PASSWORD: optionalText(200),
    /** Who emails are from, e.g. "TON X <hello@example.com>". */
    EMAIL_FROM: optionalText(200),
    /** Where replies go, if not the From address. */
    EMAIL_REPLY_TO: optionalText(200).pipe(z.email().optional()),
    /**
     * Outside production, real emails go only to these addresses (comma-separated); the rest
     * are written to the log, as SMS_ALLOWED_TO does for texts.
     */
    EMAIL_ALLOWED_TO: z
      .string()
      .trim()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean),
      )
      .pipe(z.array(z.email('are email addresses'))),

    /**
     * Where drivers send TON X fees (DFees, D-055). Optional: until set, the app says to
     * call support. Shown to every driver, so only public business details belong here.
     */
    FEES_MOMO_NUMBER: z
      .string()
      .trim()
      .max(40)
      .optional()
      .transform((v) => v || undefined),
    FEES_MOMO_NAME: z
      .string()
      .trim()
      .max(80)
      .optional()
      .transform((v) => v || undefined),
    FEES_OFFICE: z
      .string()
      .trim()
      .max(200)
      .optional()
      .transform((v) => v || undefined),

    /** The admin dashboard's address, for links in staff emails. */
    ADMIN_APP_URL: z.url().default('http://localhost:5173'),

    /**
     * Where the public tracking page lives, without the token: the receiver's text links to
     * `<TRACKING_URL>/<token>`. The page is in the admin dashboard app for now (`/track/:token`,
     * no staff session); a separate site can take it over by changing this (and CORS_ORIGINS).
     */
    TRACKING_URL: z.url().default('http://localhost:5173/track'),

    /**
     * Which proxies to trust for the caller's address (X-Forwarded-For), as Express takes it:
     * "false" (default, direct connections), a hop count such as "1", or "loopback" and
     * address lists. Rate limits and audit records use the address this gives.
     */
    TRUST_PROXY: z
      .string()
      .default('false')
      .transform((v): boolean | number | string =>
        v === 'false' ? false : /^\d+$/.test(v) ? Number(v) : v,
      )
      .refine((v) => v !== 'true', 'name the proxy (hop count or addresses), never "true"'),

    /**
     * Load and scaling (Spec §23, D-061). Each API copy opens up to DB_POOL_MAX database
     * connections (plus one for the live channel), so copies × (pool + 1) must stay under the
     * database's connection limit. A statement or an idle open transaction past its limit is
     * stopped by the database instead of holding a connection.
     */
    DB_POOL_MAX: z.coerce.number().int().min(2).max(100).default(10),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15_000),
    DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
    /**
     * What this copy runs: `all` (default; the API and the background workers), `api` (only
     * requests: scale it for traffic) or `worker` (only the job queues: dispatch timers,
     * notification sending, campaigns). Every copy still answers /health.
     */
    APP_ROLE: z.enum(['all', 'api', 'worker']).default('all'),
    /**
     * Automatic reminders to drivers, from 9:00 Ghana time: fees due and late (D-086), and
     * papers ending (D-087). `off` in the e2e tests, which call the sweeps themselves.
     */
    REMINDERS: z.enum(['on', 'off']).default('on'),
    /**
     * One log line per request: method, route pattern, status, time and request id (no
     * addresses, query strings, bodies, phone numbers or tokens). `off` in the e2e tests.
     */
    REQUEST_LOG: z.enum(['on', 'off']).default('on'),
    /**
     * Bearer token Prometheus sends to read GET /metrics (D-115). Required in production;
     * without it (development) /metrics is open to whoever can reach the port.
     */
    METRICS_TOKEN: z
      .string()
      .trim()
      .optional()
      .transform((v) => v || undefined)
      .pipe(z.string().min(32, 'Use at least 32 characters (openssl rand -hex 32)').optional()),
    /**
     * The deletion job (D-088): finished complaints 21 days on (unless held) and audit
     * records after 90 days. `off` in the e2e tests, which call the sweep themselves.
     */
    RETENTION: z.enum(['on', 'off']).default('on'),
    /**
     * Whole-app answers for the phone apps (D-094). `on`: every app request gets "TON X is
     * resting" (503 MAINTENANCE), except what a running trip needs. MAINTENANCE_UNTIL (ISO
     * time) is shown as the end, when known.
     */
    MAINTENANCE: z.enum(['on', 'off']).default('off'),
    MAINTENANCE_UNTIL: z.iso
      .datetime({ offset: true })
      .optional()
      .or(z.literal('').transform(() => undefined)),
    /**
     * The oldest app version that still works (D-094): older apps get "Update TON X to
     * continue" (426 UPDATE_REQUIRED). Empty: any version.
     */
    MIN_VERSION_CUSTOMER: appVersion,
    MIN_VERSION_DRIVER: appVersion,
    /** App Store pages for "Update now" once the apps are listed (Android uses Play). */
    STORE_URL_CUSTOMER_IOS: storeUrl,
    STORE_URL_DRIVER_IOS: storeUrl,
    /**
     * On shutdown, how long readiness reports "draining" before the copy stops taking
     * requests, so the load balancer moves traffic away first. 0 in development.
     */
    SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).max(60_000).default(0),
    /**
     * Reading a customer's trips or the staff bookings list first catches up on lost timers.
     * Each copy does that at most once per this many ms for each customer (and for staff
     * lists); the 30-second sweep still runs. 0 catches up on every read.
     */
    READ_CATCH_UP_MS: z.coerce.number().int().min(0).max(60_000).default(5_000),

    /**
     * Private file storage (ID papers, truck photos), any service speaking the Amazon S3
     * protocol. Files are never public: the API stores them and hands out links that
     * expire after a few minutes. Local development uses SeaweedFS from docker-compose.
     */
    STORAGE_ENDPOINT: z.url({ protocol: /^https?$/ }),
    STORAGE_REGION: z.string().min(1).default('us-east-1'),
    STORAGE_BUCKET: z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'must be a valid bucket name'),
    STORAGE_ACCESS_KEY: z.string().min(1),
    STORAGE_SECRET_KEY: z.string().min(1),
    /** Bucket in the path (http://host/bucket/key): needed by most self-hosted services. */
    STORAGE_FORCE_PATH_STYLE: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    /** Create the bucket at startup when it is missing. Development and tests only. */
    STORAGE_CREATE_BUCKET: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),

    /** Send the staff session cookie only over HTTPS. Defaults to on in production. */
    COOKIE_SECURE: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true')),
  })
  .superRefine((env, ctx) => {
    const apns = [env.APNS_KEY_FILE, env.APNS_KEY_ID, env.APNS_TEAM_ID].filter(Boolean).length;
    if (apns > 0 && apns < 3)
      ctx.addIssue({
        code: 'custom',
        path: ['APNS_KEY_FILE'],
        message: 'set APNS_KEY_FILE, APNS_KEY_ID and APNS_TEAM_ID together',
      });
    if (env.PUSH_PROVIDER === 'native' && !apnsSet(env) && !env.FCM_SERVICE_ACCOUNT_FILE)
      ctx.addIssue({
        code: 'custom',
        path: ['PUSH_PROVIDER'],
        message: '"native" needs Apple (APNS_*) or Firebase (FCM_SERVICE_ACCOUNT_FILE) settings',
      });
    const smsUses = new Set([env.SMS_PROVIDER, env.SMS_FALLBACK]);
    if (env.SMS_FALLBACK !== 'none' && env.SMS_FALLBACK === env.SMS_PROVIDER)
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_FALLBACK'],
        message: 'is the other gateway, not SMS_PROVIDER again',
      });
    if (env.SMS_FALLBACK !== 'none' && env.SMS_PROVIDER === 'log')
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_FALLBACK'],
        message: 'needs a real SMS_PROVIDER ("twilio" or "uellosend")',
      });
    if (smsUses.has('uellosend') && (!env.UELLOSEND_API_KEY || !env.UELLOSEND_SENDER_ID))
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_PROVIDER'],
        message: '"uellosend" needs UELLOSEND_API_KEY and UELLOSEND_SENDER_ID',
      });
    if (smsUses.has('twilio')) {
      if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_API_KEY_SID || !env.TWILIO_API_KEY_SECRET)
        ctx.addIssue({
          code: 'custom',
          path: ['SMS_PROVIDER'],
          message:
            '"twilio" needs TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET',
        });
      if (!env.TWILIO_FROM && !env.TWILIO_MESSAGING_SERVICE_SID)
        ctx.addIssue({
          code: 'custom',
          path: ['SMS_PROVIDER'],
          message: '"twilio" needs TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID',
        });
    }
    if (
      env.EMAIL_PROVIDER === 'smtp' &&
      (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASSWORD || !env.EMAIL_FROM)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_PROVIDER'],
        message: '"smtp" needs SMTP_HOST, SMTP_USER, SMTP_PASSWORD and EMAIL_FROM',
      });
    if (env.MAPS_PROVIDER === 'google' && !env.GOOGLE_MAPS_API_KEY)
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_MAPS_API_KEY'],
        message: 'MAPS_PROVIDER "google" needs GOOGLE_MAPS_API_KEY',
      });
    if (env.NODE_ENV !== 'production') return;
    if (!env.METRICS_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['METRICS_TOKEN'],
        message: 'production needs a token (32+ characters) so only Prometheus reads /metrics',
      });
    }
    if (env.SMS_PROVIDER === 'log') {
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_PROVIDER'],
        message: '"log" never sends texts and is refused in production',
      });
    }
    if (env.MAPS_PROVIDER === 'estimate') {
      ctx.addIssue({
        code: 'custom',
        path: ['MAPS_PROVIDER'],
        message: '"estimate" guesses road distances and is refused in production',
      });
    }
    if (env.PUSH_PROVIDER === 'log') {
      ctx.addIssue({
        code: 'custom',
        path: ['PUSH_PROVIDER'],
        message: '"log" never sends push notifications and is refused in production',
      });
    }
    if (env.PUSH_PROVIDER === 'native' && !(apnsSet(env) && env.FCM_SERVICE_ACCOUNT_FILE)) {
      ctx.addIssue({
        code: 'custom',
        path: ['PUSH_PROVIDER'],
        message: 'production needs both Apple (APNS_*) and Firebase (FCM_SERVICE_ACCOUNT_FILE)',
      });
    }
    if (env.EMAIL_PROVIDER === 'log') {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_PROVIDER'],
        message: '"log" never sends email and is refused in production',
      });
    }
    if (env.COOKIE_SECURE === false) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SECURE'],
        message: 'must be on in production',
      });
    }
    if (!env.STORAGE_ENDPOINT.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_ENDPOINT'],
        message: 'must use https in production',
      });
    }
    if (env.STORAGE_CREATE_BUCKET) {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_CREATE_BUCKET'],
        message: 'the production bucket is set up with its own rules, never by the API',
      });
    }
    if (env.AUTH_ACCESS_SECRET === env.AUTH_HASH_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_HASH_SECRET'],
        message: 'must differ from AUTH_ACCESS_SECRET',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Used by ConfigModule.forRoot({ validate }). */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return result.data;
}
