import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyStatus, createHttpClient, parseRateLimit, type HttpClientOptions } from '../src/connectors/http';
import { ConnectorError } from '../src/connectors/errors';

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function client(overrides: Partial<HttpClientOptions> & { fetchImpl: typeof fetch }) {
  return createHttpClient({ source: 'test', maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5, sleepImpl: async () => undefined, random: () => 0.5, ...overrides });
}

test('retries transient 5xx responses and then succeeds', async () => {
  let calls = 0;
  const http = client({
    fetchImpl: (async () => {
      calls += 1;
      return calls < 3 ? jsonResponse(500, { message: 'boom' }) : jsonResponse(200, { ok: true });
    }) as typeof fetch,
  });
  const result = await http.json<{ ok: boolean }>('https://example.test/a');
  assert.equal(result.data.ok, true);
  assert.equal(calls, 3);
});

test('honours Retry-After on 429 without exhausting retries', async () => {
  const delays: number[] = [];
  let calls = 0;
  const http = client({
    maxDelayMs: 10_000,
    sleepImpl: async (ms) => {
      delays.push(ms);
    },
    fetchImpl: (async () => {
      calls += 1;
      return calls === 1 ? jsonResponse(429, { message: 'slow down' }, { 'retry-after': '7' }) : jsonResponse(200, { ok: true });
    }) as typeof fetch,
  });
  await http.json('https://example.test/a');
  assert.equal(calls, 2);
  assert.equal(delays[0], 7000);
});

test('does not retry authentication failures', async () => {
  let calls = 0;
  const http = client({
    fetchImpl: (async () => {
      calls += 1;
      return jsonResponse(401, { message: 'unauthorized' });
    }) as typeof fetch,
  });
  await assert.rejects(() => http.json('https://example.test/a'), (error: unknown) => error instanceof ConnectorError && error.errorClass === 'auth');
  assert.equal(calls, 1);
});

test('network failures are retried and surfaced as transient connector errors', async () => {
  let calls = 0;
  const http = client({
    fetchImpl: (async () => {
      calls += 1;
      throw new Error('ECONNRESET');
    }) as typeof fetch,
  });
  await assert.rejects(() => http.json('https://example.test/a'), (error: unknown) => error instanceof ConnectorError && error.errorClass === 'transient');
  assert.equal(calls, 3);
});

test('never exceeds the configured in-flight request bound', async () => {
  let active = 0;
  let peak = 0;
  const http = client({
    maxConcurrency: 2,
    fetchImpl: (async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return jsonResponse(200, { ok: true });
    }) as typeof fetch,
  });
  await Promise.all(Array.from({ length: 8 }, (_, index) => http.json(`https://example.test/${index}`)));
  assert.ok(peak <= 2, `peak concurrency was ${peak}`);
});

test('parses GitHub and HubSpot rate-limit headers', () => {
  const github = parseRateLimit(new Headers({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1760000000' }));
  assert.equal(github.limit, 5000);
  assert.equal(github.remaining, 0);
  assert.equal(github.resetAt, 1_760_000_000_000);
  const retry = parseRateLimit(new Headers({ 'retry-after': '3' }));
  assert.equal(retry.retryAfterMs, 3000);
  const hubspot = parseRateLimit(new Headers({ 'x-hubspot-ratelimit-remaining': '1' }));
  assert.equal(hubspot.remaining, 1);
});

test('classifies HTTP status codes', () => {
  assert.equal(classifyStatus(401), 'auth');
  assert.equal(classifyStatus(403), 'permission');
  assert.equal(classifyStatus(404), 'not_found');
  assert.equal(classifyStatus(410), 'invalid_checkpoint');
  assert.equal(classifyStatus(429), 'rate_limited');
  assert.equal(classifyStatus(503), 'transient');
  assert.equal(classifyStatus(400), 'permanent');
});
