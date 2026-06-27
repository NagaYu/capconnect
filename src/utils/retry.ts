/**
 * CapConnect — Retry with exponential backoff + jitter
 * ------------------------------------------------------------------
 * A small, dependency-light retry helper used by the outbound dispatch
 * module. It retries ONLY transient failures (network errors, HTTP 429,
 * and HTTP 5xx) and never retries deterministic client errors (4xx other
 * than 429), which would just fail again and waste the provider's quota.
 */

import axios from 'axios';

export interface RetryOptions {
  /** Maximum number of attempts (including the first). Must be >= 1. */
  readonly maxAttempts: number;
  /** Base delay in milliseconds for the first backoff step. */
  readonly baseDelayMs: number;
  /** Hard cap for any single backoff delay, in milliseconds. */
  readonly maxDelayMs: number;
  /**
   * Optional sleep implementation (injectable for tests). Defaults to a
   * real timer.
   */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Optional deterministic jitter factor in [0, 1) (injectable for tests).
   * When omitted, a random factor is used.
   */
  readonly jitter?: () => number;
  /**
   * Optional hook invoked before each retry (after a failed attempt),
   * useful for logging. Receives the 1-based attempt that just failed and
   * the delay before the next attempt. Never receives PII.
   */
  readonly onRetry?: (failedAttempt: number, delayMs: number, reason: string) => void;
}

export const DEFAULT_RETRY_OPTIONS: Readonly<
  Pick<RetryOptions, 'maxAttempts' | 'baseDelayMs' | 'maxDelayMs'>
> = {
  maxAttempts: 3,
  baseDelayMs: 300,
  maxDelayMs: 5000,
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

/**
 * Decide whether a thrown error is transient (worth retrying).
 *   - Axios network/timeout errors (no HTTP response) -> retry.
 *   - HTTP 429 (rate limit) -> retry.
 *   - HTTP 5xx (server error) -> retry.
 *   - Everything else (incl. 4xx) -> do NOT retry.
 */
export function isRetryableError(err: unknown): boolean {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    if (status === undefined) {
      // No response: connection reset, DNS failure, timeout, etc.
      return true;
    }
    if (status === 429) {
      return true;
    }
    return status >= 500 && status <= 599;
  }
  // Non-axios errors are treated as non-retryable by default.
  return false;
}

/**
 * Compute the backoff delay for a given (1-based) attempt number using
 * full jitter: delay = random(0, min(maxDelay, base * 2^(attempt-1))).
 */
export function computeBackoffDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitter: () => number,
): number {
  const exponential = baseDelayMs * 2 ** (attempt - 1);
  const capped = Math.min(maxDelayMs, exponential);
  // Full jitter spreads retries to avoid thundering herds.
  return Math.floor(capped * jitter());
}

/**
 * Extract a short, PII-free reason string from an error for logging.
 */
function reasonFor(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    return status === undefined ? `network:${err.code ?? 'ERR'}` : `http:${status}`;
  }
  if (err instanceof Error) {
    return err.name;
  }
  return 'unknown';
}

/**
 * Run `task` with retries on transient failures. The task is an async
 * function returning a value; on a non-retryable error, or after the final
 * attempt, the error is re-thrown to the caller unchanged.
 */
export async function withRetry<T>(
  task: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts);
  const sleep = options.sleep ?? defaultSleep;
  const jitter = options.jitter ?? Math.random;

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await task();
    } catch (err: unknown) {
      lastError = err;
      const canRetry = attempt < maxAttempts && isRetryableError(err);
      if (!canRetry) {
        throw err;
      }
      const delay = computeBackoffDelay(
        attempt,
        options.baseDelayMs,
        options.maxDelayMs,
        jitter,
      );
      options.onRetry?.(attempt, delay, reasonFor(err));
      await sleep(delay);
    }
  }

  // Unreachable in practice (loop either returns or throws), but satisfies
  // the type checker that a value/throw always occurs.
  throw lastError;
}
