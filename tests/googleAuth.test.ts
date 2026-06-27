import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import {
  StaticTokenProvider,
  RefreshingTokenProvider,
  createGoogleTokenProvider,
} from '../src/services/googleAuth';
import type { GoogleConfig } from '../src/types/index';

const baseGoogle: GoogleConfig = {
  enabled: true,
  customerId: '1234567890',
  conversionAction: '987654321',
  developerToken: 'dev',
  oauthAccessToken: '',
  oauthTokenUri: 'https://oauth2.googleapis.com/token',
  apiVersion: 'v17',
  validateOnly: true,
};

describe('StaticTokenProvider', () => {
  it('always returns the same token', async () => {
    const p = new StaticTokenProvider('static-abc');
    await expect(p.getAccessToken()).resolves.toBe('static-abc');
    await expect(p.getAccessToken()).resolves.toBe('static-abc');
  });
});

describe('RefreshingTokenProvider', () => {
  let postSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    postSpy = vi.spyOn(axios, 'post');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches and caches a token until shortly before expiry', async () => {
    postSpy.mockResolvedValue({
      data: { access_token: 'token-1', expires_in: 3600, token_type: 'Bearer' },
      status: 200,
    } as never);

    let clock = 1_000_000;
    const p = new RefreshingTokenProvider({
      clientId: 'cid',
      clientSecret: 'secret',
      refreshToken: 'refresh',
      tokenUri: baseGoogle.oauthTokenUri,
      httpTimeoutMs: 5000,
      expirySkewMs: 60_000,
      now: () => clock,
    });

    await expect(p.getAccessToken()).resolves.toBe('token-1');
    // Second call within validity window: no new HTTP request.
    clock += 1000;
    await expect(p.getAccessToken()).resolves.toBe('token-1');
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('refreshes again after the cached token expires', async () => {
    postSpy
      .mockResolvedValueOnce({
        data: { access_token: 'token-1', expires_in: 100, token_type: 'Bearer' },
        status: 200,
      } as never)
      .mockResolvedValueOnce({
        data: { access_token: 'token-2', expires_in: 100, token_type: 'Bearer' },
        status: 200,
      } as never);

    let clock = 0;
    const p = new RefreshingTokenProvider({
      clientId: 'cid',
      clientSecret: 'secret',
      refreshToken: 'refresh',
      tokenUri: baseGoogle.oauthTokenUri,
      httpTimeoutMs: 5000,
      expirySkewMs: 10_000, // expiry = now + (100s - 10s) = 90s
      now: () => clock,
    });

    await expect(p.getAccessToken()).resolves.toBe('token-1');
    clock = 200_000; // well past expiry
    await expect(p.getAccessToken()).resolves.toBe('token-2');
    expect(postSpy).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent refreshes into a single request', async () => {
    let resolveFn: (v: unknown) => void = () => undefined;
    postSpy.mockReturnValue(
      new Promise((resolve) => {
        resolveFn = resolve;
      }) as never,
    );

    const p = new RefreshingTokenProvider({
      clientId: 'cid',
      clientSecret: 'secret',
      refreshToken: 'refresh',
      tokenUri: baseGoogle.oauthTokenUri,
      httpTimeoutMs: 5000,
      now: () => 0,
    });

    const a = p.getAccessToken();
    const b = p.getAccessToken();
    resolveFn({
      data: { access_token: 'token-shared', expires_in: 3600, token_type: 'Bearer' },
      status: 200,
    });
    await expect(a).resolves.toBe('token-shared');
    await expect(b).resolves.toBe('token-shared');
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('throws when the endpoint returns no access_token', async () => {
    postSpy.mockResolvedValue({ data: {}, status: 200 } as never);
    const p = new RefreshingTokenProvider({
      clientId: 'cid',
      clientSecret: 'secret',
      refreshToken: 'refresh',
      tokenUri: baseGoogle.oauthTokenUri,
      httpTimeoutMs: 5000,
      now: () => 0,
    });
    await expect(p.getAccessToken()).rejects.toThrow(/no access_token/i);
  });
});

describe('createGoogleTokenProvider', () => {
  it('returns a refreshing provider when refresh creds are present', () => {
    const p = createGoogleTokenProvider(
      {
        ...baseGoogle,
        oauthClientId: 'cid',
        oauthClientSecret: 'secret',
        oauthRefreshToken: 'refresh',
      },
      5000,
    );
    expect(p).toBeInstanceOf(RefreshingTokenProvider);
  });

  it('returns a static provider when only an access token is present', () => {
    const p = createGoogleTokenProvider({ ...baseGoogle, oauthAccessToken: 'abc' }, 5000);
    expect(p).toBeInstanceOf(StaticTokenProvider);
  });

  it('throws when nothing is configured', () => {
    expect(() => createGoogleTokenProvider(baseGoogle, 5000)).toThrow(/no credentials/i);
  });
});
