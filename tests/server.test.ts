import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import request from 'supertest';
import { createApp, parseConversionRequest } from '../src/server';
import type { AppConfig } from '../src/types/index';

const SECRET = 'unit-test-secret';

const config: AppConfig = {
  port: 0,
  defaultCountryCode: '81',
  webhookSecret: SECRET,
  defaultCurrency: 'JPY',
  httpTimeoutMs: 5000,
  retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 2 },
  meta: { enabled: true, pixelId: 'PIX', accessToken: 'TOK', apiVersion: 'v20.0' },
  google: {
    enabled: false,
    customerId: '',
    conversionAction: '',
    developerToken: '',
    oauthAccessToken: '',
    oauthTokenUri: 'https://oauth2.googleapis.com/token',
    apiVersion: 'v17',
    validateOnly: true,
  },
};

describe('parseConversionRequest', () => {
  it('rejects non-object body', () => {
    const r = parseConversionRequest('nope');
    expect(r.ok).toBe(false);
  });
  it('requires customer and event', () => {
    const r = parseConversionRequest({});
    expect(r.ok).toBe(false);
  });
  it('requires eventName', () => {
    const r = parseConversionRequest({ customer: { email: 'a@b.com' }, event: {} });
    expect(r.ok).toBe(false);
  });
  it('accepts a valid request and coerces eventTime', () => {
    const r = parseConversionRequest({
      customer: { email: 'a@b.com' },
      event: { eventName: 'Lead', eventTime: 123.9, value: 10 },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.event.eventTime).toBe(123);
      expect(r.value.event.eventName).toBe('Lead');
    }
  });
  it('rejects an invalid actionSource', () => {
    const r = parseConversionRequest({
      customer: { email: 'a@b.com' },
      event: { eventName: 'Lead', actionSource: 'telepathy' },
    });
    expect(r.ok).toBe(false);
  });
});

describe('HTTP endpoints', () => {
  let postSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    postSpy = vi.spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { events_received: 1, messages: [], fbtrace_id: 'trace' },
    } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('GET /healthz returns ok without auth', async () => {
    const app = createApp(config);
    const res = await request(app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.providers).toEqual({ meta: true, google: false });
  });

  it('rejects missing/invalid token with 401', async () => {
    const app = createApp(config);
    const res = await request(app)
      .post('/v1/collect')
      .set('x-capconnect-token', 'WRONG')
      .send({ customer: { email: 'a@b.com' }, event: { eventName: 'Lead' } });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('returns 400 VALIDATION_FAILED on missing eventName', async () => {
    const app = createApp(config);
    const res = await request(app)
      .post('/v1/collect')
      .set('x-capconnect-token', SECRET)
      .send({ customer: { email: 'a@b.com' }, event: {} });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  it('returns 400 on malformed JSON', async () => {
    const app = createApp(config);
    const res = await request(app)
      .post('/v1/collect')
      .set('x-capconnect-token', SECRET)
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BAD_REQUEST');
  });

  it('dispatches a valid event and returns 200 accepted', async () => {
    const app = createApp(config);
    const res = await request(app)
      .post('/v1/collect')
      .set('x-capconnect-token', SECRET)
      .send({
        customer: { email: '  John.Doe@Example.COM ', phone: '090-1234-5678' },
        event: { eventName: 'Purchase', eventId: 'evt-9', value: 100 },
      });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(true);
    expect(res.body.eventId).toBe('evt-9');
    const metaResult = res.body.results.find((r: { provider: string }) => r.provider === 'meta');
    expect(metaResult.status).toBe('sent');
    // Verify no plaintext PII left the connector in the outbound payload.
    const sentPayload = JSON.stringify(postSpy.mock.calls[0]?.[1]);
    expect(sentPayload).not.toContain('john.doe');
    expect(sentPayload).not.toContain('9012345678');
  });

  it('returns 422 when no usable identifier survives normalization', async () => {
    const app = createApp(config);
    const res = await request(app)
      .post('/v1/collect')
      .set('x-capconnect-token', SECRET)
      .send({ customer: { email: 'not-an-email' }, event: { eventName: 'Lead' } });
    expect(res.status).toBe(422);
    expect(res.body.accepted).toBe(false);
  });

  it('processes a batch and reports rejected items', async () => {
    const app = createApp(config);
    const res = await request(app)
      .post('/v1/collect/batch')
      .set('x-capconnect-token', SECRET)
      .send([
        { customer: { email: 'a@b.com' }, event: { eventName: 'Lead' } },
        { customer: { email: 'c@d.com' }, event: {} }, // invalid
      ]);
    expect(res.status).toBe(200);
    expect(res.body.processed).toBe(1);
    expect(res.body.rejected).toBe(1);
  });

  it('returns 404 for unknown routes', async () => {
    const app = createApp(config);
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
  });
});
