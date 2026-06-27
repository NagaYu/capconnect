/**
 * CapConnect — Google OAuth2 access-token provider
 * ------------------------------------------------------------------
 * Keeps the connector stateless with respect to Google credentials while
 * still allowing fully automatic token refresh.
 *
 * Two strategies:
 *   1. StaticTokenProvider     — you inject a short-lived access token via
 *                                env (GOOGLE_OAUTH_ACCESS_TOKEN); CapConnect
 *                                uses it verbatim. Refresh is your concern.
 *   2. RefreshingTokenProvider — you provide an OAuth client id/secret and a
 *                                refresh token; CapConnect exchanges them for
 *                                access tokens at the Google token endpoint,
 *                                caches the result in memory, and refreshes
 *                                automatically shortly before expiry.
 *
 * The refresh token is held only in process memory (from the environment),
 * never persisted, and never logged.
 */

import axios from 'axios';
import type { GoogleConfig } from '../types/index';

export interface GoogleTokenProvider {
  /** Resolve a currently-valid access token (may trigger a refresh). */
  getAccessToken(): Promise<string>;
}

/** Google's OAuth2 token endpoint response shape (subset we use). */
interface GoogleTokenResponse {
  readonly access_token: string;
  readonly expires_in: number;
  readonly token_type: string;
  readonly scope?: string;
}

/** A provider that always returns the same caller-supplied token. */
export class StaticTokenProvider implements GoogleTokenProvider {
  private readonly token: string;

  public constructor(token: string) {
    this.token = token;
  }

  public getAccessToken(): Promise<string> {
    return Promise.resolve(this.token);
  }
}

/**
 * A provider that exchanges a refresh token for access tokens and caches
 * them until shortly before they expire.
 */
export class RefreshingTokenProvider implements GoogleTokenProvider {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly refreshToken: string;
  private readonly tokenUri: string;
  private readonly httpTimeoutMs: number;
  /** Refresh this many milliseconds BEFORE the token actually expires. */
  private readonly expirySkewMs: number;
  private readonly now: () => number;

  /** Cached token + absolute expiry (epoch ms). */
  private cachedToken: string | undefined;
  private cachedExpiresAtMs: number;
  /** In-flight refresh, de-duplicated so concurrent callers share one fetch. */
  private inFlight: Promise<string> | undefined;

  public constructor(params: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    tokenUri: string;
    httpTimeoutMs: number;
    expirySkewMs?: number;
    /** Injectable clock for testing. Defaults to Date.now. */
    now?: () => number;
  }) {
    this.clientId = params.clientId;
    this.clientSecret = params.clientSecret;
    this.refreshToken = params.refreshToken;
    this.tokenUri = params.tokenUri;
    this.httpTimeoutMs = params.httpTimeoutMs;
    this.expirySkewMs = params.expirySkewMs ?? 60_000;
    this.now = params.now ?? ((): number => Date.now());
    this.cachedToken = undefined;
    this.cachedExpiresAtMs = 0;
    this.inFlight = undefined;
  }

  public async getAccessToken(): Promise<string> {
    const nowMs = this.now();
    if (this.cachedToken !== undefined && nowMs < this.cachedExpiresAtMs) {
      return this.cachedToken;
    }
    // Coalesce concurrent refreshes.
    if (this.inFlight !== undefined) {
      return this.inFlight;
    }
    this.inFlight = this.refresh()
      .then((token) => {
        this.inFlight = undefined;
        return token;
      })
      .catch((err: unknown) => {
        this.inFlight = undefined;
        throw err;
      });
    return this.inFlight;
  }

  private async refresh(): Promise<string> {
    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: this.refreshToken,
      grant_type: 'refresh_token',
    });

    const response = await axios.post<GoogleTokenResponse>(this.tokenUri, body.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: this.httpTimeoutMs,
      validateStatus: (status: number): boolean => status >= 200 && status < 300,
    });

    const data = response.data;
    if (!data || typeof data.access_token !== 'string' || data.access_token.length === 0) {
      throw new Error('Google token endpoint returned no access_token.');
    }

    const expiresInMs = (Number.isFinite(data.expires_in) ? data.expires_in : 0) * 1000;
    this.cachedToken = data.access_token;
    this.cachedExpiresAtMs = this.now() + Math.max(0, expiresInMs - this.expirySkewMs);
    return this.cachedToken;
  }
}

/**
 * Build the right provider from configuration:
 *   - refresh credentials present -> RefreshingTokenProvider
 *   - otherwise a static access token -> StaticTokenProvider
 *
 * @throws if neither a static token nor a full refresh-credential set is
 *         available (config validation should prevent reaching here).
 */
export function createGoogleTokenProvider(
  config: GoogleConfig,
  httpTimeoutMs: number,
): GoogleTokenProvider {
  const clientId = config.oauthClientId ?? '';
  const clientSecret = config.oauthClientSecret ?? '';
  const refreshToken = config.oauthRefreshToken ?? '';
  const hasRefreshCreds =
    clientId.length > 0 && clientSecret.length > 0 && refreshToken.length > 0;

  if (hasRefreshCreds) {
    return new RefreshingTokenProvider({
      clientId,
      clientSecret,
      refreshToken,
      tokenUri: config.oauthTokenUri,
      httpTimeoutMs,
    });
  }

  if (config.oauthAccessToken.length > 0) {
    return new StaticTokenProvider(config.oauthAccessToken);
  }

  throw new Error(
    'Google is enabled but no credentials are configured: provide either ' +
      'GOOGLE_OAUTH_ACCESS_TOKEN or the full set GOOGLE_OAUTH_CLIENT_ID + ' +
      'GOOGLE_OAUTH_CLIENT_SECRET + GOOGLE_OAUTH_REFRESH_TOKEN.',
  );
}
