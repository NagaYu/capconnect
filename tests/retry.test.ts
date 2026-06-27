import { describe, it, expect, vi } from 'vitest';
import { AxiosError } from 'axios';
import {
  isRetryableError,
  computeBackoffDelay,
  withRetry,
  type RetryOptions,
} from '../src/utils/retry';

function axiosErrorWithStatus(status: number): AxiosError {
  const err = new AxiosError('boom', 'ERR_BAD_RESPONSE');
  // @ts-expect-error - minimal response shape for the test
  err.response = { status, data: {}, statusText: '', headers: {}, config: {} };
  return err;
}

function axiosNetworkError(): AxiosError {
  return new AxiosError('network down', 'ECONNRESET');
}

describe('isRetryableError', () => {
  it('retries network errors (no response)', () => {
    expect(isRetryableError(axiosNetworkError())).toBe(true);
  });
  it('retries 429 and 5xx', () => {
    expect(isRetryableError(axiosErrorWithStatus(429))).toBe(true);
    expect(isRetryableError(axiosErrorWithStatus(500))).toBe(true);
    expect(isRetryableError(axiosErrorWithStatus(503))).toBe(true);
  });
  it('does NOT retry 4xx (other than 429)', () => {
    expect(isRetryableError(axiosErrorWithStatus(400))).toBe(false);
    expect(isRetryableError(axiosErrorWithStatus(401))).toBe(false);
    expect(isRetryableError(axiosErrorWithStatus(404))).toBe(false);
  });
  it('does NOT retry non-axios errors', () => {
    expect(isRetryableError(new Error('plain'))).toBe(false);
  });
});

describe('computeBackoffDelay', () => {
  it('grows exponentially and respects the cap (jitter=1)', () => {
    const one = () => 1;
    expect(computeBackoffDelay(1, 300, 5000, one)).toBe(300);
    expect(computeBackoffDelay(2, 300, 5000, one)).toBe(600);
    expect(computeBackoffDelay(3, 300, 5000, one)).toBe(1200);
    expect(computeBackoffDelay(10, 300, 5000, one)).toBe(5000); // capped
  });
  it('applies jitter as a fraction', () => {
    expect(computeBackoffDelay(2, 300, 5000, () => 0.5)).toBe(300);
  });
});

const fastOptions = (overrides: Partial<RetryOptions> = {}): RetryOptions => ({
  maxAttempts: 3,
  baseDelayMs: 10,
  maxDelayMs: 100,
  sleep: () => Promise.resolve(),
  jitter: () => 1,
  ...overrides,
});

describe('withRetry', () => {
  it('returns immediately on success', async () => {
    const task = vi.fn().mockResolvedValue('ok');
    await expect(withRetry(task, fastOptions())).resolves.toBe('ok');
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('retries transient errors then succeeds', async () => {
    const task = vi
      .fn()
      .mockRejectedValueOnce(axiosErrorWithStatus(503))
      .mockResolvedValueOnce('recovered');
    const onRetry = vi.fn();
    await expect(withRetry(task, fastOptions({ onRetry }))).resolves.toBe('recovered');
    expect(task).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('gives up after maxAttempts on persistent transient errors', async () => {
    const task = vi.fn().mockRejectedValue(axiosErrorWithStatus(500));
    await expect(withRetry(task, fastOptions({ maxAttempts: 3 }))).rejects.toBeInstanceOf(
      AxiosError,
    );
    expect(task).toHaveBeenCalledTimes(3);
  });

  it('does not retry non-retryable errors', async () => {
    const task = vi.fn().mockRejectedValue(axiosErrorWithStatus(400));
    await expect(withRetry(task, fastOptions())).rejects.toBeInstanceOf(AxiosError);
    expect(task).toHaveBeenCalledTimes(1);
  });
});
