import test from 'node:test';
import assert from 'node:assert/strict';
import { ConnectorError } from '../src/connectors/errors';
import { GitHubConnector, nextCursor, type GitHubIssue } from '../src/connectors/github.connector';
import type { HttpClient } from '../src/connectors/http';
import type { ExtractedPage, ExtractRequest } from '../src/connectors/sdk';

interface Call {
  url: string;
  init?: RequestInit;
}

function fakeHttp(responses: Array<{ status?: number; data: unknown; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  let index = 0;
  const http = {
    calls,
    async json<T>(url: string, init?: RequestInit) {
      calls.push({ url, init });
      const response = responses[Math.min(index, responses.length - 1)]!;
      index += 1;
      if ((response.status ?? 200) >= 400) throw new ConnectorError('github', `HTTP ${response.status}`, response.status, response.data);
      return { data: response.data as T, status: response.status ?? 200, headers: new Headers(response.headers ?? {}) };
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

const nextLink = (cursor: string) => ({ link: `<https://api.github.com/repositories/1/issues?per_page=100&page=2&after=${encodeURIComponent(cursor)}>; rel="next"` });

const issue = (id: number, extra: Partial<GitHubIssue> = {}): GitHubIssue => ({
  id,
  number: id,
  title: `Issue ${id}`,
  state: 'open',
  created_at: '2026-07-01T00:00:00Z',
  updated_at: '2026-07-12T10:00:00Z',
  user: { login: 'octocat' },
  html_url: `https://github.com/acme/repo/issues/${id}`,
  ...extra,
});

async function collect(iterable: AsyncIterable<ExtractedPage<GitHubIssue>>) {
  const pages: ExtractedPage<GitHubIssue>[] = [];
  for await (const page of iterable) pages.push(page);
  return pages;
}

const request = (overrides: Partial<ExtractRequest> = {}): ExtractRequest => ({
  stream: 'issues',
  mode: 'full',
  checkpoint: null,
  pageSize: 100,
  now: new Date('2026-07-12T12:00:00.000Z'),
  ...overrides,
});

test('parses the Link header cursor and ignores absent next links', () => {
  assert.equal(nextCursor(new Headers(nextLink('CURSOR_A'))), 'CURSOR_A');
  assert.equal(nextCursor(new Headers()), null);
  assert.equal(nextCursor(new Headers({ link: '<https://api.github.com/x>; rel="last"' })), null);
});

test('paginates with opaque cursors, excludes pull requests and checkpoints the next cursor', async () => {
  const http = fakeHttp([
    { data: [issue(1), issue(2), issue(3, { pull_request: { url: 'x' } })], headers: nextLink('CURSOR_A') },
    { data: [issue(4)] },
  ]);
  const connector = new GitHubConnector({ repository: 'acme/repo', token: 'token', pageSize: 100, http });
  const pages = await collect(connector.extract(request()));
  assert.equal(pages.length, 2);
  assert.equal(pages[0]?.records.length, 2, 'pull request filtered out');
  assert.equal(pages[0]?.hasMore, true);
  assert.equal(pages[0]?.checkpoint?.cursor, 'CURSOR_A');
  assert.equal(pages[1]?.hasMore, false);
  assert.equal(pages[1]?.checkpoint?.cursor, null);
  assert.equal(pages[1]?.checkpoint?.watermark, '2026-07-12T11:59:00.000Z');
  const first = new URL(http.calls[0]?.url ?? 'https://api.github.com');
  assert.equal(first.searchParams.get('page'), null, 'page numbers are never used');
  const second = new URL(http.calls[1]?.url ?? 'https://api.github.com');
  assert.equal(second.searchParams.get('after'), 'CURSOR_A');
});

test('incremental requests use the frozen since bound and resume from the stored cursor', async () => {
  const http = fakeHttp([{ data: [] }]);
  const connector = new GitHubConnector({ repository: 'acme/repo', token: 'token', pageSize: 100, overlapMs: 60_000, safetyLagMs: 0, http });
  await collect(connector.extract(request({ mode: 'incremental', checkpoint: { cursor: 'RESUME', watermark: '2026-07-12T09:00:00.000Z' }, now: new Date('2026-07-12T12:00:00.000Z') })));
  const url = new URL(http.calls[0]?.url ?? 'https://api.github.com');
  assert.equal(url.searchParams.get('since'), '2026-07-12T08:59:00.000Z');
  assert.equal(url.searchParams.get('after'), 'RESUME');
  assert.equal(url.searchParams.get('sort'), 'updated');
  assert.equal(url.searchParams.get('direction'), 'asc');
});

test('normalisation maps GitHub issues into the unified contract', () => {
  const connector = new GitHubConnector({ repository: 'acme/repo', http: fakeHttp([{ data: [] }]) });
  const record = connector.normalize(issue(42, { state: 'closed' }), 'issues');
  assert.deepEqual([record.source, record.stream, record.sourceId, record.recordType, record.status], ['github', 'issues', '42', 'issue', 'closed']);
  assert.equal(record.name, 'octocat');
  assert.equal(record.isDeleted, false);
  assert.equal(record.sourceUpdatedAt.toISOString(), '2026-07-12T10:00:00.000Z');
});

test('rate-limit headers produce an explicit delay', () => {
  const connector = new GitHubConnector({ repository: 'acme/repo', http: fakeHttp([{ data: [] }]) });
  assert.equal(connector.rateLimitDelayMs(new Headers({ 'retry-after': '4' })), 4000);
  assert.equal(connector.rateLimitDelayMs(new Headers()), null);
});

test('secondary rate limits, invalid cursors and permissions are classified distinctly', () => {
  const connector = new GitHubConnector({ repository: 'acme/repo', http: fakeHttp([{ data: [] }]) });
  assert.equal(connector.classifyError(new ConnectorError('github', 'HTTP 403', 403, { message: 'You have exceeded a secondary rate limit' })), 'rate_limited');
  assert.equal(connector.classifyError(new ConnectorError('github', 'HTTP 403', 403, { message: 'Resource not accessible' })), 'permission');
  assert.equal(connector.classifyError(new ConnectorError('github', 'HTTP 422', 422, { message: 'Pagination with the page parameter is not supported', errors: [{ field: 'after', code: 'invalid' }] })), 'invalid_checkpoint');
  assert.equal(connector.classifyError(new ConnectorError('github', 'HTTP 500', 500, undefined, 'transient')), 'transient');
});

test('a malformed repository configuration fails before any request', async () => {
  const connector = new GitHubConnector({ repository: 'not-a-repo', http: fakeHttp([{ data: [] }]) });
  await assert.rejects(() => collect(connector.extract(request())), (error: unknown) => error instanceof ConnectorError && error.errorClass === 'permanent');
});
