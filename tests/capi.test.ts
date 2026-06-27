import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios, { AxiosError } from 'axios';
import {
  buildMetaUserData,
  buildMetaCustomData,
  buildMetaPayload,
  buildGoogleUserIdentifiers,
  buildGooglePayload,
  sendToMeta,
  sendToGoogle,
  dispatchToAllProviders,
} from '../src/services/capi';
import type {
  HashedIdentifiers,
  EventContext,
  MetaConfig,
  GoogleConfig,
  RetryConfig,
} from '../src/types/index';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

const hashed: HashedIdentifiers = { em: HASH_A, ph: HASH_B, fn: HASH_C };

const event: EventContext = {
  eventName: 'Purchase',
  eventTime: 1_700_000_000,
  value: 4980,
  currency: 'JPY',
  orderId: 'order-1',
  gclid: 'gclid-1',
  fbc: 'fbc-1',
};

const meta: MetaConfig = {
  enabled: true,
  pixelId: 'PIX',
  accessToken: 'TOK',
  apiVersion: 'v20.0',
};

const google: GoogleConfig = {
  enabled: true,
  customerId: '1234567890',
  conversionAction: '987654321',
  developerToken: 'dev',
  oauthAccessToken: 'unused-here',
  oauthTokenUri: 'https://oauth2.googleapis.com/token',
  apiVersion: 'v17',
  validateOnly: true,
};

const retry: RetryConfig = { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 };

describe('Meta payload builders', () => {
  it('wraps hashed fields in arrays and copies un-hashed support fields', () => {
    const ud = buildMetaUserData(hashed, event);
    expect(ud.em).toEqual([HASH_A]);
    expect(ud.ph).toEqual([HASH_B]);
    expect(ud.fn).toEqual([HASH_C]);
    expect(ud.fbc).toBe('fbc-1');
  });

  it('custom_data includes value/currency/order_id', () => {
    const cd = buildMetaCustomData(event);
    expect(cd).toEqual({ value: 4980, currency: 'JPY', order_id: 'order-1' });
  });

  it('custom_data is undefined when nothing present', () => {
    expect(buildMetaCustomData({ eventName: 'Lead' })).toBeUndefined();
  });

  it('full payload carries event_id and test_event_code when set', () => {
    const payload = buildMetaPayload(hashed, event, { ...meta, testEventCode: 'TEST1' }, 'evt-1');
    expect(payload.data[0]?.event_id).toBe('evt-1');
    expect(payload.data[0]?.event_name).toBe('Purchase');
    expect(payload.test_event_code).toBe('TEST1');
  });
});

describe('Google payload builders', () => {
  it('emits one identifier per oneof (email, phone, address)', () => {
    const ids = buildGoogleUserIdentifiers(hashed);
    expect(ids).toContainEqual({ hashedEmail: HASH_A, userIdentifierSource: 'FIRST_PARTY' });
    expect(ids).toContainEqual({ hashedPhoneNumber: HASH_B, userIdentifierSource: 'FIRST_PARTY' });
    expect(ids.some((i) => i.addressInfo?.hashedFirstName === HASH_C)).toBe(true);
  });

  it('builds a conversion with resource name and RFC-3339 datetime', () => {
    const payload = buildGooglePayload(hashed, event, google);
    const conv = payload.conversions[0];
    expect(conv?.conversionAction).toBe(
      'customers/1234567890/conversionActions/987654321',
    );
    expect(conv?.conversionDateTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\+00:00$/);
    expect(conv?.gclid).toBe('gclid-1');
    expect(payload.validateOnly).toBe(true);
  });
});

describe('sendToMeta', () => {
  let postSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    postSpy = vi.spyOn(axios, 'post');
  });
  afterEach(() => vi.restoreAllMocks());

  it('skips when disabled', async () => {
    const r = await sendToMeta(hashed, event, { ...meta, enabled: false }, 'evt', 5000, retry);
    expect(r.status).toBe('skipped');
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('returns sent on a 200', async () => {
    postSpy.mockResolvedValue({
      status: 200,
      data: { events_received: 1, messages: [], fbtrace_id: 'trace-1' },
    } as never);
    const r = await sendToMeta(hashed, event, meta, 'evt', 5000, retry);
    expect(r.status).toBe('sent');
    expect(r.httpStatus).toBe(200);
    expect(r.detail).toContain('events_received=1');
  });

  it('returns error and extracts the Meta error message on 400', async () => {
    const err = new AxiosError('Request failed', 'ERR_BAD_REQUEST');
    // @ts-expect-error minimal response
    err.response = { status: 400, data: { error: { message: 'Invalid token' } } };
    postSpy.mockRejectedValue(err);
    const r = await sendToMeta(hashed, event, meta, 'evt', 5000, retry);
    expect(r.status).toBe('error');
    expect(r.httpStatus).toBe(400);
    expect(r.detail).toBe('Invalid token');
  });
});

describe('sendToGoogle', () => {
  let postSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    postSpy = vi.spyOn(axios, 'post');
  });
  afterEach(() => vi.restoreAllMocks());

  it('uses the passed access token in the Authorization header', async () => {
    postSpy.mockResolvedValue({ status: 200, data: { results: [{}] } } as never);
    const r = await sendToGoogle(hashed, event, google, 'ACCESS-XYZ', 'evt', 5000, retry);
    expect(r.status).toBe('sent');
    const callArgs = postSpy.mock.calls[0];
    const opts = callArgs?.[2] as { headers: Record<string, string> };
    expect(opts.headers.Authorization).toBe('Bearer ACCESS-XYZ');
    expect(opts.headers['developer-token']).toBe('dev');
  });

  it('reports partialFailure as an error', async () => {
    postSpy.mockResolvedValue({
      status: 200,
      data: { partialFailureError: { message: 'bad conversion action' } },
    } as never);
    const r = await sendToGoogle(hashed, event, google, 'ACCESS', 'evt', 5000, retry);
    expect(r.status).toBe('error');
    expect(r.detail).toContain('partialFailure');
  });

  it('skips when no Google-compatible identifiers exist', async () => {
    const r = await sendToGoogle({}, event, google, 'ACCESS', 'evt', 5000, retry);
    expect(r.status).toBe('skipped');
    expect(postSpy).not.toHaveBeenCalled();
  });
});

describe('dispatchToAllProviders', () => {
  let postSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    postSpy = vi.spyOn(axios, 'post');
  });
  afterEach(() => vi.restoreAllMocks());

  it('isolates a Meta failure from a Google success', async () => {
    postSpy.mockImplementation((url: unknown) => {
      if (typeof url === 'string' && url.includes('facebook.com')) {
        const err = new AxiosError('fail', 'ERR_BAD_REQUEST');
        // @ts-expect-error minimal
        err.response = { status: 400, data: { error: { message: 'meta down' } } };
        return Promise.reject(err);
      }
      return Promise.resolve({ status: 200, data: { results: [{}] } }) as never;
    });

    const results = await dispatchToAllProviders(
      hashed,
      event,
      meta,
      google,
      'ACCESS',
      'evt',
      5000,
      retry,
    );
    const metaR = results.find((r) => r.provider === 'meta');
    const googleR = results.find((r) => r.provider === 'google');
    expect(metaR?.status).toBe('error');
    expect(googleR?.status).toBe('sent');
  });
});
