import test from 'node:test';
import assert from 'node:assert/strict';
import { ConnectorError } from '../src/connectors/errors';
import { HubSpotConnector, type HubSpotContact } from '../src/connectors/hubspot.connector';
import type { HttpClient } from '../src/connectors/http';
import type { ExtractedPage, ExtractRequest } from '../src/connectors/sdk';

interface Call {
  url: string;
  init?: RequestInit;
}

function fakeHttp(responses: Array<{ status?: number; data: unknown }>) {
  const calls: Call[] = [];
  let index = 0;
  const http = {
    calls,
    async json<T>(url: string, init?: RequestInit) {
      calls.push({ url, init });
      const response = responses[Math.min(index, responses.length - 1)]!;
      index += 1;
      if ((response.status ?? 200) >= 400) throw new ConnectorError('hubspot', `HTTP ${response.status}`, response.status, response.data);
      return { data: response.data as T, status: response.status ?? 200, headers: new Headers() };
    },
    async respectRateLimit() {
      return undefined;
    },
    async request() {
      throw new Error('not used');
    },
  };
  return http as unknown as HttpClient & { calls: Call[] };
}

const contact = (id: string): HubSpotContact => ({ id, properties: { email: `${id}@example.com`, firstname: 'Ada', lastname: 'Lovelace', lastmodifieddate: '2026-07-12T10:00:00.000Z' }, updatedAt: '2026-07-12T10:00:00.000Z' });

async function collect(iterable: AsyncIterable<ExtractedPage<HubSpotContact>>) {
  const pages: ExtractedPage<HubSpotContact>[] = [];
  for await (const page of iterable) pages.push(page);
  return pages;
}

const request = (overrides: Partial<ExtractRequest> = {}): ExtractRequest => ({
  stream: 'contacts',
  mode: 'full',
  checkpoint: null,
  pageSize: 2,
  now: new Date('2026-07-12T12:00:00.000Z'),
  ...overrides,
});

test('full sync pages by cursor and anchors the watermark at run start', async () => {
  const http = fakeHttp([
    { data: { results: [contact('1'), contact('2')], paging: { next: { after: 'cursor-2' } } } },
    { data: { results: [contact('3')] } },
  ]);
  const connector = new HubSpotConnector({ accessToken: 'token', http, pageSize: 2 });
  const pages = await collect(connector.extract(request()));
  assert.equal(pages.length, 2);
  assert.equal(pages[0]?.checkpoint?.cursor, 'cursor-2');
  assert.equal(pages[0]?.checkpoint?.watermark, null);
  assert.equal(pages[1]?.checkpoint?.cursor, null);
  assert.equal(pages[1]?.checkpoint?.watermark, '2026-07-12T11:59:00.000Z');
  assert.equal(http.calls[0]?.url.includes('after='), false);
  assert.equal(http.calls[1]?.url.includes('after=cursor-2'), true);
});

test('incremental search uses a closed window and only advances the watermark on the last page', async () => {
  const http = fakeHttp([
    { data: { results: [contact('1')], paging: { next: { after: 'next' } } } },
    { data: { results: [contact('2')] } },
  ]);
  const connector = new HubSpotConnector({ accessToken: 'token', http, pageSize: 2, overlapMs: 300_000, safetyLagMs: 60_000 });
  const pages = await collect(
    connector.extract(
      request({
        mode: 'incremental',
        checkpoint: { cursor: 'resume', watermark: '2026-07-12T10:00:00.000Z', windowStart: '2026-07-12T09:55:00.000Z', windowEnd: '2026-07-12T11:59:00.000Z', pages: 0 },
      }),
    ),
  );
  const parsed = JSON.parse(String(http.calls[0]?.init?.body)) as { filterGroups: Array<{ filters: Array<{ propertyName: string; operator: string; value: string }> }>; sorts: Array<{ direction: string }> };
  assert.deepEqual(parsed.filterGroups[0]?.filters.map((filter) => [filter.operator, filter.value]), [
    ['GT', String(new Date('2026-07-12T09:55:00.000Z').getTime())],
    ['LTE', String(new Date('2026-07-12T11:59:00.000Z').getTime())],
  ]);
  assert.equal(parsed.sorts[0]?.direction, 'ASCENDING');
  assert.equal(pages[0]?.checkpoint?.watermark, '2026-07-12T10:00:00.000Z', 'watermark must not move mid-window');
  assert.equal(pages[0]?.checkpoint?.cursor, 'next');
  assert.equal(pages[1]?.checkpoint?.watermark, '2026-07-12T11:59:00.000Z', 'watermark advances only when the window completes');
});

test('incremental without a checkpoint computes a fresh overlap window', async () => {
  const http = fakeHttp([{ data: { results: [] } }]);
  const connector = new HubSpotConnector({ accessToken: 'token', http, pageSize: 100, overlapMs: 60_000, safetyLagMs: 0 });
  const pages = await collect(connector.extract(request({ mode: 'incremental', checkpoint: null, now: new Date('2026-07-12T12:00:00.000Z') })));
  const parsed = JSON.parse(String(http.calls[0]?.init?.body)) as { filterGroups: Array<{ filters: Array<{ value: string }> }> };
  const [lower, upper] = parsed.filterGroups[0]!.filters.map((filter) => Number(filter.value));
  assert.equal(upper, new Date('2026-07-12T12:00:00.000Z').getTime());
  assert.ok(lower < upper);
  assert.equal(pages[0]?.checkpoint?.watermark, '2026-07-12T12:00:00.000Z');
});

test('classifies expired cursors and authentication failures', () => {
  const connector = new HubSpotConnector({ accessToken: 'token', http: fakeHttp([{ data: {} }]) });
  assert.equal(connector.classifyError(new ConnectorError('hubspot', 'HTTP 400', 400, { message: 'Invalid after cursor' })), 'invalid_checkpoint');
  assert.equal(connector.classifyError(new ConnectorError('hubspot', 'HTTP 401', 401, undefined, 'auth')), 'auth');
  assert.equal(connector.classifyError(new ConnectorError('hubspot', 'HTTP 500', 500, undefined, 'transient')), 'transient');
});

test('normalisation produces a stable identity and active status', () => {
  const connector = new HubSpotConnector({ accessToken: 'token', http: fakeHttp([{ data: {} }]) });
  const record = connector.normalize({ id: '9', properties: { firstname: 'Ada', lastname: 'Lovelace', email: 'ada@example.com' }, updatedAt: '2026-07-12T10:00:00.000Z' }, 'contacts');
  assert.equal(record.sourceId, '9');
  assert.equal(record.name, 'Ada Lovelace');
  assert.equal(record.stream, 'contacts');
  assert.equal(record.status, 'active');
});
