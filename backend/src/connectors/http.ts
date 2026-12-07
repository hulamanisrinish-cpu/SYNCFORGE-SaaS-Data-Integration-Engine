import { ConnectorError } from './errors';
import type { ErrorClass } from './sdk';

export interface RateLimitInfo {
  limit: number | null;
  remaining: number | null;
  /** Epoch milliseconds at which the window resets, when the provider exposes it. */
  resetAt: number | null;
  retryAfterMs: number | null;
}

const integer = (value: string | null): number | null => {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

/**
 * Reads the rate-limit headers used by GitHub (`x-ratelimit-*`, `retry-after`) and HubSpot
 * (`x-hubspot-ratelimit-*`). Unknown providers simply yield nulls.
 */
export function parseRateLimit(headers: Headers): RateLimitInfo {
  const limit = integer(headers.get('x-ratelimit-limit') ?? headers.get('x-hubspot-ratelimit-max'));
  const remaining = integer(headers.get('x-ratelimit-remaining') ?? headers.get('x-hubspot-ratelimit-remaining'));
  const resetSeconds = integer(headers.get('x-ratelimit-reset') ?? headers.get('x-hubspot-ratelimit-reset'));
  const retryAfterSeconds = integer(headers.get('retry-after'));
  const retryAfterDate = headers.get('retry-after');
  let retryAfterMs: number | null = null;
  if (retryAfterSeconds !== null) retryAfterMs = retryAfterSeconds * 1000;
  else if (retryAfterDate) {
    const at = Date.parse(retryAfterDate);
    if (Number.isFinite(at)) retryAfterMs = Math.max(0, at - Date.now());
  }
  return {
    limit,
    remaining,
    // resetSeconds can be an epoch timestamp (GitHub) or a relative value; treat large values as epoch.
    resetAt: resetSeconds === null ? null : resetSeconds > 1_000_000_000 ? resetSeconds * 1000 : Date.now() + resetSeconds * 1000,
    retryAfterMs,
  };
}

export function classifyStatus(status: number): ErrorClass {
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 404) return 'not_found';
  if (status === 410) return 'invalid_checkpoint';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'transient';
  return 'permanent';
}

export function shouldRetry(errorClass: ErrorClass): boolean {
  return errorClass === 'transient' || errorClass === 'rate_limited';
}

export interface HttpClientOptions {
  source: string;
  /** Per-attempt timeout. Default 15s. */
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Maximum in-flight requests for this provider. Default 4. */
  maxConcurrency?: number;
  userAgent?: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface HttpResult<T> {
  data: T;
  status: number;
  headers: Headers;
}

/** Bounded semaphore: never allows more than `limit` concurrent provider requests. */
export function createSemaphore(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async function acquire(): Promise<() => void> {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active -= 1;
      const next = queue.shift();
      if (next) next();
    };
  };
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Provider HTTP client with:
 * - bounded concurrency, connection reuse (global undici agent),
 * - per-attempt timeout and cancellation,
 * - retry for network/5xx/429 only, exponential backoff with full jitter,
 * - `Retry-After` / `x-ratelimit-reset` honouring,
 * - JSON parsing that never throws the raw body into the error message.
 */
export function createHttpClient(options: HttpClientOptions) {
  const source = options.source;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const doFetch = options.fetchImpl ?? fetch;
  const sleep = options.sleepImpl ?? defaultSleep;
  const random = options.random ?? Math.random;
  const acquire = createSemaphore(options.maxConcurrency ?? 4);
  const jitter = (attempt: number): number => {
    const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    return Math.round(ceiling / 2 + random() * (ceiling / 2));
  };

  async function once<T>(url: string, init: RequestInit, signal?: AbortSignal): Promise<HttpResult<T>> {
    const release = await acquire();
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error(`request timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
      const response = await doFetch(url, {
        ...init,
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          'user-agent': options.userAgent ?? 'SyncForge/1.0',
          ...(init.headers as Record<string, string> | undefined),
        },
      });
      const text = await response.text();
      let data: unknown;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      return { data: data as T, status: response.status, headers: response.headers };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      release();
    }
  }

  async function request<T>(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<HttpResult<T>> {
    let attempt = 0;
    let lastError: unknown;
    for (;;) {
      try {
        const result = await once<T>(url, init, signal);
        if (result.status >= 200 && result.status < 300) return result;
        const info = parseRateLimit(result.headers);
        const errorClass = classifyStatus(result.status);
        const error = new ConnectorError(
          source,
          `${source} request failed with HTTP ${result.status}`,
          result.status,
          result.data,
          errorClass,
          info.retryAfterMs ?? undefined,
        );
        if (!shouldRetry(errorClass) || attempt >= maxRetries) throw error;
        const waitMs = info.retryAfterMs ?? jitter(attempt);
        attempt += 1;
        await sleep(Math.min(waitMs, maxDelayMs), signal);
      } catch (error) {
        lastError = error;
        if (signal?.aborted) throw error;
        if (error instanceof ConnectorError) {
          if (!shouldRetry(error.errorClass) || attempt >= maxRetries) throw error;
          attempt += 1;
          await sleep(error.retryAfterMs ?? jitter(attempt), signal);
          continue;
        }
        // Network-level failures (DNS, reset, timeout) are transient.
        if (attempt >= maxRetries) {
          throw new ConnectorError(source, `${source} request failed: ${error instanceof Error ? error.message : String(error)}`, undefined, undefined, 'transient');
        }
        attempt += 1;
        await sleep(jitter(attempt), signal);
      }
    }
    throw lastError;
  }

  return {
    request,
    async json<T>(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<HttpResult<T>> {
      return request<T>(url, init, signal);
    },
    /** Proactive throttle: wait when the previous page reported an exhausted window. */
    async respectRateLimit(headers: Headers, signal?: AbortSignal): Promise<void> {
      const info = parseRateLimit(headers);
      if (info.remaining !== null && info.remaining <= 0 && info.resetAt) {
        const waitMs = Math.max(0, Math.min(info.resetAt - Date.now(), maxDelayMs));
        if (waitMs > 0) await sleep(waitMs, signal);
      }
    },
  };
}

export type HttpClient = ReturnType<typeof createHttpClient>;
