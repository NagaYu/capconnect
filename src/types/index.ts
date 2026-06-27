/**
 * CapConnect — Type Definitions
 * ------------------------------------------------------------------
 * Single source of truth for every shape that flows through the
 * connector: inbound (raw) customer data, the normalized + hashed
 * intermediate representation, the provider-specific payloads, and
 * the API response envelopes returned to the caller.
 *
 * ZERO-KNOWLEDGE GUARANTEE:
 *   Raw PII fields (email/phone/name/...) only ever exist on the
 *   `RawCustomerData` shape. The moment data is normalized it is
 *   immediately SHA-256 hashed into `HashedIdentifiers`. No type in
 *   this file that is persisted, logged, or returned to a client
 *   carries plaintext PII.
 */

/* ============================================================================
 * 1. Inbound / Raw data (lives in memory only, never persisted or logged)
 * ========================================================================== */

/**
 * Raw, un-normalized customer identifiers as received from an upstream
 * webhook or a parsed CSV row. Every field is optional because real-world
 * inbound data is partial; downstream code decides what is "enough".
 */
export interface RawCustomerData {
  /** Plaintext email address, e.g. "  John.Doe@Example.COM ". */
  readonly email?: string;
  /** Plaintext phone number in any format, e.g. "+81 (90) 1234-5678". */
  readonly phone?: string;
  /** Given / first name. */
  readonly firstName?: string;
  /** Family / last name. */
  readonly lastName?: string;
  /** ISO 3166-1 alpha-2 country code, e.g. "JP", "US". */
  readonly country?: string;
  /** City name. */
  readonly city?: string;
  /** State / region. For US, the 2-letter code; otherwise free text. */
  readonly state?: string;
  /** Postal / ZIP code. */
  readonly zip?: string;
  /** Date of birth in any parseable format; normalized to YYYYMMDD. */
  readonly dateOfBirth?: string;
  /** Gender; normalized to "m" | "f". */
  readonly gender?: string;
  /** A stable, non-PII external identifier you assign to the user. */
  readonly externalId?: string;
}

/**
 * Non-hashed, "support data" that the conversion APIs accept in the clear.
 * These are *not* personal identifiers and are sent un-hashed.
 */
export interface EventContext {
  /** The conversion event name, e.g. "Purchase", "Lead", "CompleteRegistration". */
  readonly eventName: string;
  /** Unix epoch time (seconds) the event occurred. Defaults to "now". */
  readonly eventTime?: number;
  /**
   * A globally-unique id for this event used by Meta to deduplicate against
   * the browser-side Pixel. If omitted, the connector generates one.
   */
  readonly eventId?: string;
  /** The URL where the conversion happened (Meta `event_source_url`). */
  readonly eventSourceUrl?: string;
  /** Meta action source. Defaults to "website". */
  readonly actionSource?: MetaActionSource;
  /** Monetary value of the conversion. */
  readonly value?: number;
  /** ISO-4217 currency code, e.g. "JPY", "USD". */
  readonly currency?: string;
  /** Order / transaction id for Google Enhanced Conversions. */
  readonly orderId?: string;
  /** Meta click id (fbc) captured client-side. Sent un-hashed. */
  readonly fbc?: string;
  /** Meta browser id (fbp) captured client-side. Sent un-hashed. */
  readonly fbp?: string;
  /** Google click id (gclid) captured client-side. Sent un-hashed. */
  readonly gclid?: string;
  /** End-user IP address (un-hashed; improves match quality). */
  readonly clientIpAddress?: string;
  /** End-user User-Agent string (un-hashed; improves match quality). */
  readonly clientUserAgent?: string;
}

export type MetaActionSource =
  | 'email'
  | 'website'
  | 'app'
  | 'phone_call'
  | 'chat'
  | 'physical_store'
  | 'system_generated'
  | 'other';

/**
 * The complete inbound contract for the connector's webhook endpoint.
 */
export interface ConversionRequest {
  /** Identifiers to be normalized + hashed. */
  readonly customer: RawCustomerData;
  /** Event metadata (sent un-hashed). */
  readonly event: EventContext;
}

/* ============================================================================
 * 2. Normalized + Hashed intermediate representation (safe to forward)
 * ========================================================================== */

/**
 * Every value here is a lowercase hex SHA-256 digest (64 chars) — except the
 * support fields that the APIs require in the clear, which are carried on
 * `EventContext`, not here.
 */
export interface HashedIdentifiers {
  /** SHA-256 of normalized email. */
  readonly em?: string;
  /** SHA-256 of normalized E.164-ish phone (digits only, no '+'). */
  readonly ph?: string;
  /** SHA-256 of normalized first name. */
  readonly fn?: string;
  /** SHA-256 of normalized last name. */
  readonly ln?: string;
  /** SHA-256 of normalized country (alpha-2, lowercased). */
  readonly country?: string;
  /** SHA-256 of normalized city. */
  readonly ct?: string;
  /** SHA-256 of normalized state. */
  readonly st?: string;
  /** SHA-256 of normalized zip. */
  readonly zp?: string;
  /** SHA-256 of normalized date of birth (YYYYMMDD). */
  readonly db?: string;
  /** SHA-256 of normalized gender ("m" | "f"). */
  readonly ge?: string;
  /**
   * external_id is hashed for Meta. Stored here as the hashed value.
   */
  readonly externalId?: string;
}

/* ============================================================================
 * 3. Meta Conversions API payload shapes
 * ========================================================================== */

/**
 * Meta `user_data` object. Array-valued multi-key fields per Meta spec.
 * Un-hashed support fields (fbc/fbp/ip/ua) sit alongside hashed arrays.
 */
export interface MetaUserData {
  readonly em?: readonly string[];
  readonly ph?: readonly string[];
  readonly fn?: readonly string[];
  readonly ln?: readonly string[];
  readonly country?: readonly string[];
  readonly ct?: readonly string[];
  readonly st?: readonly string[];
  readonly zp?: readonly string[];
  readonly db?: readonly string[];
  readonly ge?: readonly string[];
  readonly external_id?: readonly string[];
  readonly fbc?: string;
  readonly fbp?: string;
  readonly client_ip_address?: string;
  readonly client_user_agent?: string;
}

export interface MetaCustomData {
  readonly value?: number;
  readonly currency?: string;
  readonly order_id?: string;
}

export interface MetaServerEvent {
  readonly event_name: string;
  readonly event_time: number;
  readonly event_id: string;
  readonly action_source: MetaActionSource;
  readonly event_source_url?: string;
  readonly user_data: MetaUserData;
  readonly custom_data?: MetaCustomData;
}

export interface MetaCapiPayload {
  readonly data: readonly MetaServerEvent[];
  /** Only present when CAPI_TEST_EVENT_CODE is configured. */
  readonly test_event_code?: string;
}

/** Successful Meta CAPI response body. */
export interface MetaCapiResponse {
  readonly events_received: number;
  readonly messages: readonly string[];
  readonly fbtrace_id: string;
}

/* ============================================================================
 * 4. Google Ads API — Enhanced Conversions for Leads (uploadClickConversions
 *    / uploadConversionAdjustments use a similar userIdentifiers shape)
 * ========================================================================== */

export interface GoogleUserIdentifier {
  /** Exactly one identifier field is set per object (oneof). */
  readonly hashedEmail?: string;
  readonly hashedPhoneNumber?: string;
  readonly addressInfo?: GoogleOfflineUserAddressInfo;
  /** How the identifier was obtained. */
  readonly userIdentifierSource?: GoogleUserIdentifierSource;
}

export type GoogleUserIdentifierSource =
  | 'UNSPECIFIED'
  | 'UNKNOWN'
  | 'FIRST_PARTY'
  | 'THIRD_PARTY';

export interface GoogleOfflineUserAddressInfo {
  readonly hashedFirstName?: string;
  readonly hashedLastName?: string;
  readonly hashedStreetAddress?: string;
  readonly city?: string;
  readonly state?: string;
  readonly countryCode?: string;
  readonly postalCode?: string;
}

export interface GoogleClickConversion {
  readonly conversionAction: string;
  readonly conversionDateTime: string;
  readonly conversionValue?: number;
  readonly currencyCode?: string;
  readonly orderId?: string;
  readonly gclid?: string;
  readonly userIdentifiers: readonly GoogleUserIdentifier[];
}

export interface GoogleAdsUploadPayload {
  readonly conversions: readonly GoogleClickConversion[];
  readonly partialFailure: boolean;
  readonly validateOnly: boolean;
}

export interface GoogleAdsPartialFailureError {
  readonly code?: number;
  readonly message?: string;
  readonly details?: readonly unknown[];
}

export interface GoogleAdsUploadResponse {
  readonly results?: readonly unknown[];
  readonly partialFailureError?: GoogleAdsPartialFailureError;
}

/* ============================================================================
 * 5. Connector-internal dispatch result envelopes
 * ========================================================================== */

export type DispatchStatus = 'sent' | 'skipped' | 'error';

export interface ProviderDispatchResult {
  readonly provider: 'meta' | 'google';
  readonly status: DispatchStatus;
  /** HTTP status code from the provider, when a request was actually made. */
  readonly httpStatus?: number;
  /** Human-readable detail (never contains PII). */
  readonly detail?: string;
  /** The id Meta/Google can be reconciled against (event_id / order_id). */
  readonly reference?: string;
}

export interface ConversionResponse {
  /** The deduplication event id this request was processed under. */
  readonly eventId: string;
  /** Per-provider outcome. */
  readonly results: readonly ProviderDispatchResult[];
  /** Overall acceptance: true if at least one provider accepted the event. */
  readonly accepted: boolean;
}

/* ============================================================================
 * 6. Runtime configuration (resolved from environment variables)
 * ========================================================================== */

export interface MetaConfig {
  readonly enabled: boolean;
  readonly pixelId: string;
  readonly accessToken: string;
  readonly apiVersion: string;
  /** Optional: enables Meta's Test Events tool. */
  readonly testEventCode?: string;
}

export interface GoogleConfig {
  readonly enabled: boolean;
  readonly customerId: string;
  readonly conversionAction: string;
  readonly developerToken: string;
  /**
   * A pre-issued OAuth2 access token. Used by the StaticTokenProvider when
   * no refresh credentials are supplied. May be empty when refresh creds
   * are configured instead.
   */
  readonly oauthAccessToken: string;
  /** OAuth2 client id (for automatic refresh-token exchange). */
  readonly oauthClientId?: string;
  /** OAuth2 client secret (for automatic refresh-token exchange). */
  readonly oauthClientSecret?: string;
  /** OAuth2 refresh token (for automatic refresh-token exchange). */
  readonly oauthRefreshToken?: string;
  /** OAuth2 token endpoint. Defaults to Google's standard endpoint. */
  readonly oauthTokenUri: string;
  readonly loginCustomerId?: string;
  readonly apiVersion: string;
  /** When true, Google only validates and does not record conversions. */
  readonly validateOnly: boolean;
}

/** Numeric retry/backoff knobs resolved from the environment. */
export interface RetryConfig {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export interface AppConfig {
  readonly port: number;
  readonly defaultCountryCode: string;
  /** Shared secret required in the `x-capconnect-token` header. */
  readonly webhookSecret: string;
  /** Default ISO-4217 currency when an event omits one. */
  readonly defaultCurrency: string;
  /** Outbound HTTP timeout in milliseconds. */
  readonly httpTimeoutMs: number;
  /** Retry/backoff policy for transient provider failures. */
  readonly retry: RetryConfig;
  readonly meta: MetaConfig;
  readonly google: GoogleConfig;
}

/* ============================================================================
 * 7. Generic API error envelope returned by the Express layer
 * ========================================================================== */

export interface ApiErrorResponse {
  readonly error: string;
  readonly code: ApiErrorCode;
  readonly details?: readonly string[];
}

export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'BAD_REQUEST'
  | 'VALIDATION_FAILED'
  | 'NO_PROVIDERS_ENABLED'
  | 'UPSTREAM_ERROR'
  | 'INTERNAL_ERROR';
