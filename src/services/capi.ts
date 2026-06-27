/**
 * CapConnect — Outbound Dispatch Module
 * ------------------------------------------------------------------
 * Builds provider-specific payloads from already-hashed identifiers and
 * POSTs them asynchronously to:
 *   - Meta Conversions API   (graph.facebook.com)
 *   - Google Ads API         (googleads.googleapis.com :uploadClickConversions)
 *
 * This module NEVER sees plaintext PII — it only ever receives the
 * `HashedIdentifiers` produced by the normalizer plus the un-hashed
 * `EventContext` support fields the APIs explicitly allow in the clear.
 */

import axios, { AxiosError } from 'axios';
import type {
  EventContext,
  HashedIdentifiers,
  MetaConfig,
  GoogleConfig,
  RetryConfig,
  MetaUserData,
  MetaCustomData,
  MetaServerEvent,
  MetaCapiPayload,
  MetaCapiResponse,
  GoogleUserIdentifier,
  GoogleOfflineUserAddressInfo,
  GoogleClickConversion,
  GoogleAdsUploadPayload,
  GoogleAdsUploadResponse,
  ProviderDispatchResult,
} from '../types/index';
import { withRetry, type RetryOptions } from '../utils/retry';

/**
 * Build a RetryOptions from the connector's numeric RetryConfig, attaching a
 * PII-free retry logger tagged with the provider name.
 */
function retryOptionsFor(provider: 'meta' | 'google', retry: RetryConfig): RetryOptions {
  return {
    maxAttempts: retry.maxAttempts,
    baseDelayMs: retry.baseDelayMs,
    maxDelayMs: retry.maxDelayMs,
    onRetry: (failedAttempt: number, delayMs: number, reason: string): void => {
      // eslint-disable-next-line no-console
      console.warn(
        `[capconnect] ${provider} attempt ${failedAttempt} failed (${reason}); ` +
          `retrying in ${delayMs}ms`,
      );
    },
  };
}

/* ============================================================================
 * Shared helpers
 * ========================================================================== */

/** Current Unix time in whole seconds. */
function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Convert a Unix-seconds timestamp into the RFC-3339 string Google requires
 * for `conversionDateTime`, e.g. "2025-01-31 12:00:00+00:00".
 * Google mandates an explicit offset; we emit UTC ("+00:00").
 */
function toGoogleDateTime(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));
  const yyyy = d.getUTCFullYear();
  const mm = pad(d.getUTCMonth() + 1);
  const dd = pad(d.getUTCDate());
  const hh = pad(d.getUTCHours());
  const mi = pad(d.getUTCMinutes());
  const ss = pad(d.getUTCSeconds());
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}+00:00`;
}

/**
 * Extract a safe, PII-free error detail from an unknown thrown value.
 * We deliberately surface provider error *messages* (which are about the
 * request, not the user) but never echo back the payload we sent.
 */
function describeError(err: unknown): { httpStatus?: number; detail: string } {
  if (axios.isAxiosError(err)) {
    const axiosErr = err as AxiosError<unknown>;
    const status = axiosErr.response?.status;
    const data = axiosErr.response?.data;
    let detail = axiosErr.message;
    if (data && typeof data === 'object') {
      // Meta:   { error: { message, code, error_subcode, fbtrace_id } }
      // Google: { error: { code, message, status } }
      const maybe = data as { error?: { message?: unknown } };
      if (maybe.error && typeof maybe.error.message === 'string') {
        detail = maybe.error.message;
      } else {
        try {
          detail = JSON.stringify(data).slice(0, 500);
        } catch {
          /* keep axios message */
        }
      }
    }
    return status === undefined ? { detail } : { httpStatus: status, detail };
  }
  if (err instanceof Error) {
    return { detail: err.message };
  }
  return { detail: 'Unknown error' };
}

/* ============================================================================
 * Meta Conversions API
 * ========================================================================== */

/**
 * Build the Meta `user_data` object. Hashed fields are wrapped in arrays
 * (Meta supports multiple hashed values per key); support fields are scalar.
 */
export function buildMetaUserData(
  hashed: HashedIdentifiers,
  event: EventContext,
): MetaUserData {
  const userData: {
    -readonly [K in keyof MetaUserData]: MetaUserData[K];
  } = {};

  if (hashed.em !== undefined) {
    userData.em = [hashed.em];
  }
  if (hashed.ph !== undefined) {
    userData.ph = [hashed.ph];
  }
  if (hashed.fn !== undefined) {
    userData.fn = [hashed.fn];
  }
  if (hashed.ln !== undefined) {
    userData.ln = [hashed.ln];
  }
  if (hashed.country !== undefined) {
    userData.country = [hashed.country];
  }
  if (hashed.ct !== undefined) {
    userData.ct = [hashed.ct];
  }
  if (hashed.st !== undefined) {
    userData.st = [hashed.st];
  }
  if (hashed.zp !== undefined) {
    userData.zp = [hashed.zp];
  }
  if (hashed.db !== undefined) {
    userData.db = [hashed.db];
  }
  if (hashed.ge !== undefined) {
    userData.ge = [hashed.ge];
  }
  if (hashed.externalId !== undefined) {
    userData.external_id = [hashed.externalId];
  }

  // Un-hashed support fields (sent in the clear, per Meta spec).
  if (event.fbc !== undefined && event.fbc.length > 0) {
    userData.fbc = event.fbc;
  }
  if (event.fbp !== undefined && event.fbp.length > 0) {
    userData.fbp = event.fbp;
  }
  if (event.clientIpAddress !== undefined && event.clientIpAddress.length > 0) {
    userData.client_ip_address = event.clientIpAddress;
  }
  if (event.clientUserAgent !== undefined && event.clientUserAgent.length > 0) {
    userData.client_user_agent = event.clientUserAgent;
  }

  return userData;
}

/** Build the optional Meta `custom_data` object. */
export function buildMetaCustomData(event: EventContext): MetaCustomData | undefined {
  const custom: {
    -readonly [K in keyof MetaCustomData]: MetaCustomData[K];
  } = {};
  let populated = false;

  if (event.value !== undefined) {
    custom.value = event.value;
    populated = true;
  }
  if (event.currency !== undefined && event.currency.length > 0) {
    custom.currency = event.currency;
    populated = true;
  }
  if (event.orderId !== undefined && event.orderId.length > 0) {
    custom.order_id = event.orderId;
    populated = true;
  }

  return populated ? custom : undefined;
}

/**
 * Assemble the full Meta CAPI payload for a single event.
 *
 * @param eventId The resolved deduplication id (always present by this point).
 */
export function buildMetaPayload(
  hashed: HashedIdentifiers,
  event: EventContext,
  config: MetaConfig,
  eventId: string,
): MetaCapiPayload {
  const userData = buildMetaUserData(hashed, event);
  const customData = buildMetaCustomData(event);

  const serverEvent: {
    -readonly [K in keyof MetaServerEvent]: MetaServerEvent[K];
  } = {
    event_name: event.eventName,
    event_time: event.eventTime ?? nowInSeconds(),
    event_id: eventId,
    action_source: event.actionSource ?? 'website',
    user_data: userData,
  };

  if (event.eventSourceUrl !== undefined && event.eventSourceUrl.length > 0) {
    serverEvent.event_source_url = event.eventSourceUrl;
  }
  if (customData !== undefined) {
    serverEvent.custom_data = customData;
  }

  const payload: {
    -readonly [K in keyof MetaCapiPayload]: MetaCapiPayload[K];
  } = {
    data: [serverEvent],
  };

  if (config.testEventCode !== undefined && config.testEventCode.length > 0) {
    payload.test_event_code = config.testEventCode;
  }

  return payload;
}

/**
 * POST a single conversion event to the Meta Conversions API.
 * Returns a structured, PII-free dispatch result (never throws).
 */
export async function sendToMeta(
  hashed: HashedIdentifiers,
  event: EventContext,
  config: MetaConfig,
  eventId: string,
  httpTimeoutMs: number,
  retry: RetryConfig,
): Promise<ProviderDispatchResult> {
  if (!config.enabled) {
    return {
      provider: 'meta',
      status: 'skipped',
      detail: 'Meta dispatch disabled by configuration',
      reference: eventId,
    };
  }

  const url = `https://graph.facebook.com/${config.apiVersion}/${config.pixelId}/events`;
  const payload = buildMetaPayload(hashed, event, config, eventId);

  try {
    const response = await withRetry(
      () =>
        axios.post<MetaCapiResponse>(url, payload, {
          params: { access_token: config.accessToken },
          headers: { 'Content-Type': 'application/json' },
          timeout: httpTimeoutMs,
          // We handle non-2xx ourselves via try/catch.
          validateStatus: (status: number): boolean => status >= 200 && status < 300,
        }),
      retryOptionsFor('meta', retry),
    );

    const received = response.data?.events_received ?? 0;
    return {
      provider: 'meta',
      status: 'sent',
      httpStatus: response.status,
      detail: `events_received=${received} fbtrace_id=${response.data?.fbtrace_id ?? 'n/a'}`,
      reference: eventId,
    };
  } catch (err: unknown) {
    const { httpStatus, detail } = describeError(err);
    return {
      provider: 'meta',
      status: 'error',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      detail,
      reference: eventId,
    };
  }
}

/* ============================================================================
 * Google Ads API — uploadClickConversions (Enhanced Conversions)
 * ========================================================================== */

/**
 * Build the Google `userIdentifiers` array from hashed identifiers.
 * Each identifier object carries exactly ONE oneof field (email, phone,
 * or addressInfo) per Google's contract.
 */
export function buildGoogleUserIdentifiers(
  hashed: HashedIdentifiers,
): GoogleUserIdentifier[] {
  const identifiers: GoogleUserIdentifier[] = [];

  if (hashed.em !== undefined) {
    identifiers.push({
      hashedEmail: hashed.em,
      userIdentifierSource: 'FIRST_PARTY',
    });
  }
  if (hashed.ph !== undefined) {
    identifiers.push({
      hashedPhoneNumber: hashed.ph,
      userIdentifierSource: 'FIRST_PARTY',
    });
  }

  // Build an address-info identifier only if we have hashed name parts and/or
  // un-hashed locality fields. NOTE: Google wants first/last name HASHED but
  // city/state/country/postal in the CLEAR. Our normalizer hashed the
  // locality fields for Meta, so for Google we only forward what Google can
  // use without plaintext: hashed first/last name.
  const addressInfo: {
    -readonly [K in keyof GoogleOfflineUserAddressInfo]: GoogleOfflineUserAddressInfo[K];
  } = {};
  let hasAddress = false;

  if (hashed.fn !== undefined) {
    addressInfo.hashedFirstName = hashed.fn;
    hasAddress = true;
  }
  if (hashed.ln !== undefined) {
    addressInfo.hashedLastName = hashed.ln;
    hasAddress = true;
  }

  if (hasAddress) {
    identifiers.push({
      addressInfo,
      userIdentifierSource: 'FIRST_PARTY',
    });
  }

  return identifiers;
}

/**
 * Assemble the Google Ads uploadClickConversions request body.
 */
export function buildGooglePayload(
  hashed: HashedIdentifiers,
  event: EventContext,
  config: GoogleConfig,
): GoogleAdsUploadPayload {
  const conversion: {
    -readonly [K in keyof GoogleClickConversion]: GoogleClickConversion[K];
  } = {
    conversionAction: `customers/${config.customerId}/conversionActions/${config.conversionAction}`,
    conversionDateTime: toGoogleDateTime(event.eventTime ?? nowInSeconds()),
    userIdentifiers: buildGoogleUserIdentifiers(hashed),
  };

  if (event.value !== undefined) {
    conversion.conversionValue = event.value;
  }
  if (event.currency !== undefined && event.currency.length > 0) {
    conversion.currencyCode = event.currency;
  }
  if (event.orderId !== undefined && event.orderId.length > 0) {
    conversion.orderId = event.orderId;
  }
  if (event.gclid !== undefined && event.gclid.length > 0) {
    conversion.gclid = event.gclid;
  }

  return {
    conversions: [conversion],
    partialFailure: true,
    validateOnly: config.validateOnly,
  };
}

/**
 * POST a single conversion to the Google Ads API.
 * Returns a structured, PII-free dispatch result (never throws).
 */
export async function sendToGoogle(
  hashed: HashedIdentifiers,
  event: EventContext,
  config: GoogleConfig,
  accessToken: string,
  eventId: string,
  httpTimeoutMs: number,
  retry: RetryConfig,
): Promise<ProviderDispatchResult> {
  if (!config.enabled) {
    return {
      provider: 'google',
      status: 'skipped',
      detail: 'Google dispatch disabled by configuration',
      reference: event.orderId ?? eventId,
    };
  }

  const payload = buildGooglePayload(hashed, event, config);

  if (payload.conversions[0]?.userIdentifiers.length === 0) {
    return {
      provider: 'google',
      status: 'skipped',
      detail: 'No Google-compatible user identifiers present',
      reference: event.orderId ?? eventId,
    };
  }

  const url =
    `https://googleads.googleapis.com/${config.apiVersion}/customers/` +
    `${config.customerId}:uploadClickConversions`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'developer-token': config.developerToken,
  };
  if (config.loginCustomerId !== undefined && config.loginCustomerId.length > 0) {
    headers['login-customer-id'] = config.loginCustomerId;
  }

  try {
    const response = await withRetry(
      () =>
        axios.post<GoogleAdsUploadResponse>(url, payload, {
          headers,
          timeout: httpTimeoutMs,
          validateStatus: (status: number): boolean => status >= 200 && status < 300,
        }),
      retryOptionsFor('google', retry),
    );

    const partialError = response.data?.partialFailureError;
    if (partialError && typeof partialError.message === 'string' && partialError.message.length > 0) {
      return {
        provider: 'google',
        status: 'error',
        httpStatus: response.status,
        detail: `partialFailure: ${partialError.message}`,
        reference: event.orderId ?? eventId,
      };
    }

    const resultCount = response.data?.results?.length ?? 0;
    return {
      provider: 'google',
      status: 'sent',
      httpStatus: response.status,
      detail: config.validateOnly
        ? 'validateOnly=true (no conversion recorded)'
        : `results=${resultCount}`,
      reference: event.orderId ?? eventId,
    };
  } catch (err: unknown) {
    const { httpStatus, detail } = describeError(err);
    return {
      provider: 'google',
      status: 'error',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      detail,
      reference: event.orderId ?? eventId,
    };
  }
}

/* ============================================================================
 * Fan-out: dispatch to all enabled providers concurrently
 * ========================================================================== */

/**
 * Send a single normalized+hashed event to every enabled provider in
 * parallel. Each provider's failure is isolated — one failing does not
 * block or fail the other.
 */
export async function dispatchToAllProviders(
  hashed: HashedIdentifiers,
  event: EventContext,
  meta: MetaConfig,
  google: GoogleConfig,
  googleAccessToken: string,
  eventId: string,
  httpTimeoutMs: number,
  retry: RetryConfig,
): Promise<ProviderDispatchResult[]> {
  const tasks: Array<Promise<ProviderDispatchResult>> = [
    sendToMeta(hashed, event, meta, eventId, httpTimeoutMs, retry),
    sendToGoogle(hashed, event, google, googleAccessToken, eventId, httpTimeoutMs, retry),
  ];
  return Promise.all(tasks);
}
