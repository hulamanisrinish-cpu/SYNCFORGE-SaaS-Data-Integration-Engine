import { loadEnv } from '../config/env';
import type { UnifiedInput } from '../types/domain';
import { ConnectorError } from './errors';
import { createHttpClient, parseRateLimit, type HttpClient } from './http';
import { discoverFields, schemaVersion, type Connector, type ErrorClass, type ExtractRequest, type ExtractedPage, type FieldDefinition, type StreamCheckpoint, type StreamDefinition, type StreamSchema } from './sdk';
import { computeIncrementalWindow } from './watermark';

export interface GitHubIssue {
  id: number;
  number: number;
  title: string;
  state: string;
  html_url?: string;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  body?: string | null;
  user?: { login?: string } | null;
  labels?: Array<{ name?: string }>;
  pull_request?: unknown;
  repository_url?: string;
}

export const GITHUB_STREAM: StreamDefinition = {
  name: 'issues',
  label: 'Repository issues',
  recordType: 'issue',
  supportsIncremental: true,
  checkpointStrategy: 'page',
  primaryKey: 'id',
};

const API = 'https://api.github.com';

export interface GitHubOptions {
  token?: string;
  /** `owner/repo`. Required: the connector will not guess a repository. */
  repository?: string;
  pageSize?: number;
  overlapMs?: number;
  safetyLagMs?: number;
  http?: HttpClient;
}

export class GitHubConnector implements Connector<GitHubIssue> {
  readonly source = 'github' as const;
  readonly streams = [GITHUB_STREAM] as const;
  private readonly options: GitHubOptions;
  private readonly http: HttpClient;

  constructor(options: GitHubOptions = {}) {
    this.options = options;
    this.http = options.http ?? createHttpClient({ source: 'github', maxConcurrency: 1, maxRetries: 3 });
  }

  private repository(): string {
    const repository = this.options.repository ?? loadEnv().GITHUB_REPOSITORY;
    if (!repository) throw new ConnectorError(this.source, 'GITHUB_REPOSITORY is not configured (expected owner/repo)', 400, undefined, 'permanent');
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
      throw new ConnectorError(this.source, `GITHUB_REPOSITORY "${repository}" is not in owner/repo form`, 400, undefined, 'permanent');
    }
    return repository;
  }

  private token(): string | undefined {
    const token = this.options.token ?? loadEnv().GITHUB_TOKEN;
    return token && token.length > 0 ? token : undefined;
  }

  private headers(): Record<string, string> {
    const token = this.token();
    return {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  }

  private pageSize(): number {
    const configured = this.options.pageSize ?? loadEnv().SYNC_PAGE_SIZE;
    return Math.min(100, Math.max(1, configured));
  }

  async validateConnection(signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
    try {
      const response = await this.http.json<{ full_name?: string }>(`${API}/repos/${this.repository()}`, { headers: this.headers() }, signal);
      const authenticated = Boolean(this.token());
      return {
        ok: response.status === 200,
        message: `${response.data.full_name ?? this.repository()} reachable (${authenticated ? 'authenticated' : 'unauthenticated, 60 requests/hour'})`,
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'GitHub validation failed' };
    }
  }

  async discoverSchema(stream: string, signal?: AbortSignal): Promise<StreamSchema> {
    this.assertStream(stream);
    const declared: FieldDefinition[] = [
      { name: 'id', type: 'number', nullable: false },
      { name: 'number', type: 'number', nullable: false },
      { name: 'title', type: 'string', nullable: false },
      { name: 'state', type: 'string', nullable: false },
      { name: 'created_at', type: 'timestamp', nullable: false },
      { name: 'updated_at', type: 'timestamp', nullable: false },
      { name: 'closed_at', type: 'timestamp', nullable: true },
      { name: 'user.login', type: 'string', nullable: true },
      { name: 'labels', type: 'object', nullable: true },
      { name: 'html_url', type: 'string', nullable: true },
    ];
    let sampleSize = 0;
    let fields = declared;
    try {
      const response = await this.http.json<GitHubIssue[]>(`${API}/repos/${this.repository()}/issues?per_page=1&state=all`, { headers: this.headers() }, signal);
      const samples = response.data.map((issue) => ({ ...issue, 'user.login': issue.user?.login ?? null }));
      fields = discoverFields(declared, samples);
      sampleSize = samples.length;
    } catch {
      // Schema discovery is best-effort; declared fields remain authoritative.
    }
    return { source: this.source, stream, fields, sampleSize, version: schemaVersion(fields) };
  }

  async *extract(request: ExtractRequest): AsyncIterable<ExtractedPage<GitHubIssue>> {
    this.assertStream(request.stream);
    const previous = request.checkpoint?.watermark ? new Date(request.checkpoint.watermark) : null;
    const window = request.checkpoint?.windowStart && request.checkpoint.windowEnd
      ? { start: new Date(request.checkpoint.windowStart), end: new Date(request.checkpoint.windowEnd) }
      : computeIncrementalWindow({
          watermark: request.mode === 'incremental' ? previous : null,
          now: request.now,
          overlapMs: this.options.overlapMs ?? 5 * 60_000,
          safetyLagMs: this.options.safetyLagMs ?? 60_000,
        });

    // GitHub rejects page-number pagination past 1,000 results and returns an opaque `after` cursor
    // in the Link header. The cursor is the only safe resumable checkpoint for large repositories,
    // so it is stored verbatim and sent back as `after`.
    let after = request.checkpoint?.cursor ?? null;
    const perPage = this.pageSize();
    let pages = request.checkpoint?.pages ?? 0;

    for (;;) {
      const search = new URLSearchParams({ state: 'all', sort: 'updated', direction: 'asc', per_page: String(perPage) });
      if (request.mode === 'incremental') search.set('since', window.start.toISOString());
      if (after) search.set('after', after);
      const response = await this.http.json<GitHubIssue[]>(`${API}/repos/${this.repository()}/issues?${search}`, { headers: this.headers() }, request.signal);
      const raw = Array.isArray(response.data) ? response.data : [];
      // The issues endpoint also returns pull requests; this stream is issues only.
      const records = raw.filter((issue) => !issue.pull_request);
      const next = nextCursor(response.headers);
      pages += 1;
      const checkpoint: StreamCheckpoint = {
        cursor: next,
        pages,
        windowStart: window.start.toISOString(),
        windowEnd: window.end.toISOString(),
        watermark: next ? (previous ? previous.toISOString() : null) : window.end.toISOString(),
      };
      const info = parseRateLimit(response.headers);
      if (info.remaining !== null && info.remaining <= 1 && info.resetAt) {
        const waitMs = Math.max(0, Math.min(info.resetAt - Date.now(), 60_000));
        if (waitMs > 0) await delay(waitMs, request.signal);
      }
      yield { records, checkpoint, hasMore: Boolean(next) };
      if (!next) return;
      after = next;
    }
  }

  normalize(record: GitHubIssue, stream: string): UnifiedInput {
    this.assertStream(stream);
    const updatedAt = new Date(record.updated_at);
    return {
      source: this.source,
      stream,
      sourceId: String(record.id),
      recordType: 'issue',
      name: record.user?.login ?? null,
      email: null,
      title: record.title ?? null,
      amount: null,
      status: record.state ?? null,
      sourceUpdatedAt: Number.isNaN(updatedAt.getTime()) ? new Date(0) : updatedAt,
      rawData: record,
      isDeleted: false,
    };
  }

  classifyError(error: unknown): ErrorClass {
    if (error instanceof ConnectorError) {
      if (error.status === 403 && /rate limit|secondary rate/i.test(JSON.stringify(error.body ?? ''))) return 'rate_limited';
      if (error.status === 401) return 'auth';
      if (error.status === 403) return 'permission';
      if (error.status === 404) return 'not_found';
      if (error.status === 429) return 'rate_limited';
      // 422 with an invalid cursor means a persisted checkpoint can no longer be resumed.
      if (error.status === 422 && /cursor|pagination|after|before/i.test(JSON.stringify(error.body ?? ''))) return 'invalid_checkpoint';
      if (error.status !== undefined && error.status >= 500) return 'transient';
      return error.errorClass;
    }
    return 'transient';
  }

  rateLimitDelayMs(headers: Headers): number | null {
    const info = parseRateLimit(headers);
    if (info.retryAfterMs !== null) return info.retryAfterMs;
    if (info.remaining === 0 && info.resetAt) return Math.max(0, info.resetAt - Date.now());
    return null;
  }

  private assertStream(stream: string): void {
    if (!this.streams.some((definition) => definition.name === stream)) {
      throw new ConnectorError(this.source, `Unknown GitHub stream "${stream}"`, 400, undefined, 'permanent');
    }
  }
}

/** Extracts the opaque cursor from GitHub's `Link: <...>; rel="next"` header. */
export function nextCursor(headers: Headers): string | null {
  const link = headers.get('link');
  if (!link) return null;
  const match = /<([^>]+)>;\s*rel="next"/.exec(link);
  if (!match?.[1]) return null;
  try {
    const url = new URL(match[1]);
    return url.searchParams.get('after');
  } catch {
    return null;
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    setTimeout(resolve, ms);
  });
}
