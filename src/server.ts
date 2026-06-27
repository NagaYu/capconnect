/**
 * CapConnect — Express Server (entry point)
 * ------------------------------------------------------------------
 * Exposes a hardened webhook that:
 *   1. Authenticates the caller with a shared secret.
 *   2. Validates the inbound JSON contract.
 *   3. Normalizes + SHA-256 hashes all PII IN MEMORY (zero-knowledge).
 *   4. Fans the hashed event out to Meta CAPI + Google Ads concurrently.
 *   5. Returns a structured, PII-free dispatch report.
 *
 * No request body containing PII is ever written to disk or logged.
 */

import { randomUUID, timingSafeEqual } from 'crypto';
import express, {
  type Express,
  type Request,
  type Response,
  type NextFunction,
} from 'express';
import { config as loadDotenv } from 'dotenv';

import type {
  AppConfig,
  ConversionRequest,
  ConversionResponse,
  RawCustomerData,
  EventContext,
  ProviderDispatchResult,
  ApiErrorResponse,
  ApiErrorCode,
  MetaActionSource,
} from './types/index';
import { normalizeAndHash, hasAtLeastOneIdentifier } from './utils/normalizer';
import { dispatchToAllProviders } from './services/capi';
import {
  createGoogleTokenProvider,
  type GoogleTokenProvider,
} from './services/googleAuth';

loadDotenv();

/* ============================================================================
 * Configuration loading & validation
 * ========================================================================== */

function readEnv(name: string, fallback?: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    if (fallback !== undefined) {
      return fallback;
    }
    return '';
  }
  return value;
}

function readBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function readInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Build the immutable runtime configuration from environment variables and
 * eagerly validate that every *enabled* provider has its required secrets.
 * Throws on misconfiguration so the process fails fast at boot.
 */
export function loadConfig(): AppConfig {
  const metaEnabled = readBool('META_ENABLED', true);
  const googleEnabled = readBool('GOOGLE_ENABLED', true);

  const metaTestEventCode = readEnv('META_TEST_EVENT_CODE');
  const googleLoginCustomerId = readEnv('GOOGLE_LOGIN_CUSTOMER_ID');
  const googleClientId = readEnv('GOOGLE_OAUTH_CLIENT_ID');
  const googleClientSecret = readEnv('GOOGLE_OAUTH_CLIENT_SECRET');
  const googleRefreshToken = readEnv('GOOGLE_OAUTH_REFRESH_TOKEN');

  const config: AppConfig = {
    port: readInt('PORT', 3000),
    defaultCountryCode: readEnv('DEFAULT_COUNTRY_CODE', '81').replace(/\D+/g, '') || '81',
    webhookSecret: readEnv('WEBHOOK_SECRET'),
    defaultCurrency: readEnv('DEFAULT_CURRENCY', 'JPY'),
    httpTimeoutMs: readInt('HTTP_TIMEOUT_MS', 10000),
    retry: {
      maxAttempts: readInt('RETRY_MAX_ATTEMPTS', 3),
      baseDelayMs: readInt('RETRY_BASE_DELAY_MS', 300),
      maxDelayMs: readInt('RETRY_MAX_DELAY_MS', 5000),
    },
    meta: {
      enabled: metaEnabled,
      pixelId: readEnv('META_PIXEL_ID'),
      accessToken: readEnv('META_ACCESS_TOKEN'),
      apiVersion: readEnv('META_API_VERSION', 'v20.0'),
      ...(metaTestEventCode.length > 0 ? { testEventCode: metaTestEventCode } : {}),
    },
    google: {
      enabled: googleEnabled,
      customerId: readEnv('GOOGLE_CUSTOMER_ID').replace(/-/g, ''),
      conversionAction: readEnv('GOOGLE_CONVERSION_ACTION_ID'),
      developerToken: readEnv('GOOGLE_DEVELOPER_TOKEN'),
      oauthAccessToken: readEnv('GOOGLE_OAUTH_ACCESS_TOKEN'),
      oauthTokenUri: readEnv('GOOGLE_OAUTH_TOKEN_URI', 'https://oauth2.googleapis.com/token'),
      apiVersion: readEnv('GOOGLE_API_VERSION', 'v17'),
      validateOnly: readBool('GOOGLE_VALIDATE_ONLY', false),
      ...(googleClientId.length > 0 ? { oauthClientId: googleClientId } : {}),
      ...(googleClientSecret.length > 0 ? { oauthClientSecret: googleClientSecret } : {}),
      ...(googleRefreshToken.length > 0 ? { oauthRefreshToken: googleRefreshToken } : {}),
      ...(googleLoginCustomerId.length > 0
        ? { loginCustomerId: googleLoginCustomerId.replace(/-/g, '') }
        : {}),
    },
  };

  const problems: string[] = [];

  if (config.webhookSecret.length === 0) {
    problems.push('WEBHOOK_SECRET is required (shared secret for the x-capconnect-token header).');
  }

  if (config.meta.enabled) {
    if (config.meta.pixelId.length === 0) {
      problems.push('META_PIXEL_ID is required when META_ENABLED=true.');
    }
    if (config.meta.accessToken.length === 0) {
      problems.push('META_ACCESS_TOKEN is required when META_ENABLED=true.');
    }
  }

  if (config.google.enabled) {
    if (config.google.customerId.length === 0) {
      problems.push('GOOGLE_CUSTOMER_ID is required when GOOGLE_ENABLED=true.');
    }
    if (config.google.conversionAction.length === 0) {
      problems.push('GOOGLE_CONVERSION_ACTION_ID is required when GOOGLE_ENABLED=true.');
    }
    if (config.google.developerToken.length === 0) {
      problems.push('GOOGLE_DEVELOPER_TOKEN is required when GOOGLE_ENABLED=true.');
    }
    const hasStaticToken = config.google.oauthAccessToken.length > 0;
    const hasRefreshCreds =
      (config.google.oauthClientId ?? '').length > 0 &&
      (config.google.oauthClientSecret ?? '').length > 0 &&
      (config.google.oauthRefreshToken ?? '').length > 0;
    if (!hasStaticToken && !hasRefreshCreds) {
      problems.push(
        'Google auth is not configured: provide either GOOGLE_OAUTH_ACCESS_TOKEN, or ' +
          'the full set GOOGLE_OAUTH_CLIENT_ID + GOOGLE_OAUTH_CLIENT_SECRET + ' +
          'GOOGLE_OAUTH_REFRESH_TOKEN (for automatic refresh).',
      );
    }
  }

  if (!config.meta.enabled && !config.google.enabled) {
    problems.push('At least one of META_ENABLED / GOOGLE_ENABLED must be true.');
  }

  if (problems.length > 0) {
    throw new Error(`CapConnect configuration error:\n  - ${problems.join('\n  - ')}`);
  }

  return config;
}

/* ============================================================================
 * Security: constant-time secret comparison
 * ========================================================================== */

/**
 * Compare two secrets without leaking length/match timing.
 */
function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    // Still perform a comparison to keep timing roughly constant.
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

/* ============================================================================
 * Request validation
 * ========================================================================== */

const VALID_ACTION_SOURCES: ReadonlySet<MetaActionSource> = new Set<MetaActionSource>([
  'email',
  'website',
  'app',
  'phone_call',
  'chat',
  'physical_store',
  'system_generated',
  'other',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Parse and validate the inbound body into a strongly-typed ConversionRequest.
 * Returns either the parsed value or a list of human-readable error strings.
 */
export function parseConversionRequest(
  body: unknown,
): { ok: true; value: ConversionRequest } | { ok: false; errors: string[] } {
  const errors: string[] = [];

  if (!isPlainObject(body)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }

  const customerRaw = body['customer'];
  const eventRaw = body['event'];

  if (!isPlainObject(customerRaw)) {
    errors.push('`customer` is required and must be an object.');
  }
  if (!isPlainObject(eventRaw)) {
    errors.push('`event` is required and must be an object.');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const c = customerRaw as Record<string, unknown>;
  const e = eventRaw as Record<string, unknown>;

  // ---- customer (all optional, but at least one identifier required) ----
  const customer: {
    -readonly [K in keyof RawCustomerData]: RawCustomerData[K];
  } = {};
  const customerKeys: ReadonlyArray<keyof RawCustomerData> = [
    'email',
    'phone',
    'firstName',
    'lastName',
    'country',
    'city',
    'state',
    'zip',
    'dateOfBirth',
    'gender',
    'externalId',
  ];
  for (const key of customerKeys) {
    const v = asOptionalString(c[key]);
    if (v !== undefined) {
      customer[key] = v;
    }
  }

  // ---- event ----
  const eventName = asOptionalString(e['eventName']);
  if (eventName === undefined || eventName.trim().length === 0) {
    errors.push('`event.eventName` is required and must be a non-empty string.');
  }

  const actionSourceRaw = asOptionalString(e['actionSource']);
  if (
    actionSourceRaw !== undefined &&
    !VALID_ACTION_SOURCES.has(actionSourceRaw as MetaActionSource)
  ) {
    errors.push(
      `\`event.actionSource\` must be one of: ${Array.from(VALID_ACTION_SOURCES).join(', ')}.`,
    );
  }

  const eventTime = asOptionalNumber(e['eventTime']);
  const value = asOptionalNumber(e['value']);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const event: {
    -readonly [K in keyof EventContext]: EventContext[K];
  } = {
    // eventName validated as defined above.
    eventName: (eventName as string).trim(),
  };

  if (eventTime !== undefined) {
    event.eventTime = Math.floor(eventTime);
  }
  if (value !== undefined) {
    event.value = value;
  }
  if (actionSourceRaw !== undefined) {
    event.actionSource = actionSourceRaw as MetaActionSource;
  }

  const optionalStringEventKeys: ReadonlyArray<
    Exclude<keyof EventContext, 'eventName' | 'eventTime' | 'value' | 'actionSource'>
  > = [
    'eventId',
    'eventSourceUrl',
    'currency',
    'orderId',
    'fbc',
    'fbp',
    'gclid',
    'clientIpAddress',
    'clientUserAgent',
  ];
  for (const key of optionalStringEventKeys) {
    const v = asOptionalString(e[key]);
    if (v !== undefined && v.length > 0) {
      event[key] = v;
    }
  }

  return { ok: true, value: { customer, event } };
}

/* ============================================================================
 * Core processing: one ConversionRequest -> ConversionResponse
 * ========================================================================== */

export async function processConversion(
  req: ConversionRequest,
  config: AppConfig,
  googleTokenProvider: GoogleTokenProvider,
): Promise<ConversionResponse> {
  // Resolve / generate the deduplication event id.
  const eventId =
    req.event.eventId !== undefined && req.event.eventId.length > 0
      ? req.event.eventId
      : randomUUID();

  // Apply the connector-level default currency if the caller omitted one.
  const event: EventContext =
    req.event.currency === undefined
      ? { ...req.event, currency: config.defaultCurrency }
      : req.event;

  // ---- ZERO-KNOWLEDGE BOUNDARY: normalize + hash, in memory only ----
  const hashed = normalizeAndHash(req.customer, config.defaultCountryCode);

  if (!hasAtLeastOneIdentifier(hashed)) {
    const skipped: ProviderDispatchResult[] = [
      {
        provider: 'meta',
        status: 'skipped',
        detail: 'No usable identifiers after normalization',
        reference: eventId,
      },
      {
        provider: 'google',
        status: 'skipped',
        detail: 'No usable identifiers after normalization',
        reference: eventId,
      },
    ];
    return { eventId, results: skipped, accepted: false };
  }

  // Resolve the Google access token (may trigger an automatic refresh). When
  // Google is disabled we skip resolution entirely; when resolution fails we
  // isolate it to a Google-only error so Meta still dispatches.
  let googleAccessToken = '';
  let googleAuthError: string | undefined;
  if (config.google.enabled) {
    try {
      googleAccessToken = await googleTokenProvider.getAccessToken();
    } catch (err: unknown) {
      googleAuthError = err instanceof Error ? err.message : 'Google token resolution failed';
    }
  }

  if (googleAuthError !== undefined) {
    // Dispatch only to Meta; synthesize a Google error result.
    const metaResult = await dispatchToAllProviders(
      hashed,
      event,
      config.meta,
      { ...config.google, enabled: false },
      '',
      eventId,
      config.httpTimeoutMs,
      config.retry,
    );
    const results: ProviderDispatchResult[] = metaResult.map((r) =>
      r.provider === 'google'
        ? {
            provider: 'google',
            status: 'error',
            detail: `auth: ${googleAuthError}`,
            reference: event.orderId ?? eventId,
          }
        : r,
    );
    return { eventId, results, accepted: results.some((r) => r.status === 'sent') };
  }

  const results = await dispatchToAllProviders(
    hashed,
    event,
    config.meta,
    config.google,
    googleAccessToken,
    eventId,
    config.httpTimeoutMs,
    config.retry,
  );

  const accepted = results.some((r) => r.status === 'sent');
  return { eventId, results, accepted };
}

/* ============================================================================
 * Express application factory
 * ========================================================================== */

function sendApiError(
  res: Response,
  httpStatus: number,
  code: ApiErrorCode,
  error: string,
  details?: string[],
): void {
  const body: ApiErrorResponse =
    details !== undefined && details.length > 0
      ? { error, code, details }
      : { error, code };
  res.status(httpStatus).json(body);
}

export function createApp(config: AppConfig): Express {
  const app = express();

  // Build the Google token provider once at startup. When Google is disabled
  // we use a no-op provider so the rest of the wiring stays uniform.
  const googleTokenProvider: GoogleTokenProvider = config.google.enabled
    ? createGoogleTokenProvider(config.google, config.httpTimeoutMs)
    : { getAccessToken: (): Promise<string> => Promise.resolve('') };

  // Hard cap body size — these payloads are tiny; refuse anything large.
  app.use(express.json({ limit: '256kb' }));

  // Strip server fingerprinting.
  app.disable('x-powered-by');

  // ---- Auth middleware (applies to the webhook routes) ----
  const authenticate = (req: Request, res: Response, next: NextFunction): void => {
    const header = req.header('x-capconnect-token') ?? '';
    if (header.length === 0 || !secretsMatch(header, config.webhookSecret)) {
      sendApiError(res, 401, 'UNAUTHORIZED', 'Missing or invalid x-capconnect-token header.');
      return;
    }
    next();
  };

  // ---- Health check (no auth, no PII) ----
  app.get('/healthz', (_req: Request, res: Response): void => {
    res.status(200).json({
      status: 'ok',
      service: 'capconnect',
      providers: {
        meta: config.meta.enabled,
        google: config.google.enabled,
      },
    });
  });

  // ---- Single-event webhook ----
  app.post('/v1/collect', authenticate, (req: Request, res: Response): void => {
    const parsed = parseConversionRequest(req.body);
    if (!parsed.ok) {
      sendApiError(
        res,
        400,
        'VALIDATION_FAILED',
        'Request validation failed.',
        parsed.errors,
      );
      return;
    }

    processConversion(parsed.value, config, googleTokenProvider)
      .then((result: ConversionResponse) => {
        const httpStatus = result.accepted ? 200 : 422;
        res.status(httpStatus).json(result);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'Unknown error';
        sendApiError(res, 502, 'UPSTREAM_ERROR', 'Failed to dispatch conversion.', [message]);
      });
  });

  // ---- Batch webhook (array of events) ----
  app.post('/v1/collect/batch', authenticate, (req: Request, res: Response): void => {
    const body: unknown = req.body;
    if (!Array.isArray(body)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'Batch endpoint expects a JSON array of events.');
      return;
    }
    if (body.length === 0) {
      sendApiError(res, 400, 'BAD_REQUEST', 'Batch array must contain at least one event.');
      return;
    }
    if (body.length > 1000) {
      sendApiError(res, 400, 'BAD_REQUEST', 'Batch size exceeds the 1000-event limit.');
      return;
    }

    const parsedItems: ConversionRequest[] = [];
    const validationErrors: string[] = [];
    body.forEach((item, index) => {
      const parsed = parseConversionRequest(item);
      if (parsed.ok) {
        parsedItems.push(parsed.value);
      } else {
        validationErrors.push(`[${index}] ${parsed.errors.join('; ')}`);
      }
    });

    if (parsedItems.length === 0) {
      sendApiError(
        res,
        400,
        'VALIDATION_FAILED',
        'No valid events in batch.',
        validationErrors,
      );
      return;
    }

    Promise.all(parsedItems.map((item) => processConversion(item, config, googleTokenProvider)))
      .then((results: ConversionResponse[]) => {
        res.status(200).json({
          processed: results.length,
          rejected: validationErrors.length,
          validationErrors,
          results,
        });
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'Unknown error';
        sendApiError(res, 502, 'UPSTREAM_ERROR', 'Failed to dispatch batch.', [message]);
      });
  });

  // ---- 404 ----
  app.use((_req: Request, res: Response): void => {
    sendApiError(res, 404, 'BAD_REQUEST', 'Not found.');
  });

  // ---- Centralized error handler (also catches malformed JSON) ----
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction): void => {
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
      sendApiError(res, 400, 'BAD_REQUEST', 'Malformed JSON body.');
      return;
    }
    const message = err instanceof Error ? err.message : 'Unexpected server error';
    sendApiError(res, 500, 'INTERNAL_ERROR', message);
  });

  return app;
}

/* ============================================================================
 * Bootstrap
 * ========================================================================== */

export function runServer(): void {
  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console
    console.error(message);
    process.exit(1);
  }

  const app = createApp(config);

  const server = app.listen(config.port, () => {
    // eslint-disable-next-line no-console
    console.log(
      `CapConnect listening on :${config.port} ` +
        `(meta=${config.meta.enabled}, google=${config.google.enabled}, ` +
        `defaultCC=${config.defaultCountryCode})`,
    );
  });

  const shutdown = (signal: string): void => {
    // eslint-disable-next-line no-console
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(() => {
      // eslint-disable-next-line no-console
      console.log('HTTP server closed.');
      process.exit(0);
    });
    // Force-exit if connections linger.
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Only auto-start when executed directly (so the app can be imported in tests).
if (require.main === module) {
  runServer();
}
