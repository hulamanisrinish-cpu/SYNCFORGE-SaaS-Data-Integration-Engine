import { loadEnv } from '../config/env';
import { normalizeHubSpot } from '../normalizers';
import type { UnifiedInput } from '../types/domain';
import { ConnectorError } from './errors';
import { createHttpClient, parseRateLimit, type HttpClient } from './http';
import { discoverFields, schemaVersion, type Connector, type ErrorClass, type ExtractRequest, type ExtractedPage, type FieldDefinition, type StreamCheckpoint, type StreamDefinition, type StreamSchema } from './sdk';
import { classifyCheckpointError, computeIncrementalWindow } from './watermark';

export interface HubSpotContact {
  id: string;
  properties: Record<string, string | null>;
  createdAt?: string;
  updatedAt?: string;
  archived?: boolean;
}

interface SearchResponse {
  results: HubSpotContact[];
  paging?: { next?: { after: string; link?: string } };
}

interface PropertyMeta {
  name: string;
  type?: string;
  fieldType?: string;
  calculated?: boolean;
  modificationMetadata?: { readOnlyValue?: boolean };
}

export const HUBSPOT_STREAM: StreamDefinition = {
  name: 'contacts',
  label: 'CRM contacts',
  recordType: 'contact',
  supportsIncremental: true,
  checkpointStrategy: 'page',
  primaryKey: 'id',
};

const CONTACT_PROPERTIES = ['email', 'firstname', 'lastname', 'createdate', 'lastmodifieddate'];
const SEARCH_URL = 'https://api.hubapi.com/crm/v3/objects/contacts/search';
const LIST_URL = 'https://api.hubapi.com/crm/v3/objects/contacts';

const mapPropertyType = (meta: PropertyMeta): FieldDefinition['type'] => {
  if (meta.type === 'number' || meta.fieldType === 'number') return 'number';
  if (meta.type === 'bool' || meta.fieldType === 'booleancheckbox') return 'boolean';
  if (meta.type === 'datetime' || meta.fieldType === 'date') return 'timestamp';
  if (meta.type === 'object' || meta.fieldType === 'calculation_equation') return 'object';
  return 'string';
};

export interface HubSpotOptions {
  accessToken?: string;
  pageSize?: number;
  /** Deliberate overlap re-read on every incremental run. */
  overlapMs?: number;
  /** Protects against provider transactions committing after the clock was captured. */
  safetyLagMs?: number;
  http?: HttpClient;
}

export class HubSpotConnector implements Connector<HubSpotContact> {
  readonly source = 'hubspot' as const;
  readonly streams = [HUBSPOT_STREAM] as const;
  private readonly options: HubSpotOptions;
  private readonly http: HttpClient;

  constructor(options: HubSpotOptions = {}) {
    this.options = options;
    this.http = options.http ?? createHttpClient({ source: 'hubspot', maxConcurrency: 2, maxRetries: 3 });
  }

  private token(): string {
    const token = this.options.accessToken ?? loadEnv().HUBSPOT_ACCESS_TOKEN;
    if (!token) throw new ConnectorError(this.source, 'HUBSPOT_ACCESS_TOKEN is not configured', 401, undefined, 'auth');
    return token;
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token()}`, 'content-type': 'application/json' };
  }

  private pageSize(): number {
    return this.options.pageSize ?? loadEnv().SYNC_PAGE_SIZE;
  }

  async validateConnection(signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
    try {
      const response = await this.http.json<unknown>(`${LIST_URL}?limit=1`, { headers: this.headers() }, signal);
      return { ok: response.status === 200, message: 'HubSpot CRM contacts reachable' };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'HubSpot validation failed' };
    }
  }

  async discoverSchema(stream: string, signal?: AbortSignal): Promise<StreamSchema> {
    this.assertStream(stream);
    const declared: FieldDefinition[] = [
      { name: 'id', type: 'string', nullable: false },
      { name: 'email', type: 'string', nullable: true },
      { name: 'firstname', type: 'string', nullable: true },
      { name: 'lastname', type: 'string', nullable: true },
      { name: 'createdate', type: 'timestamp', nullable: true },
      { name: 'lastmodifieddate', type: 'timestamp', nullable: true },
    ];
    let fields = declared;
    let sampleSize = 0;
    try {
      const response = await this.http.json<{ results?: PropertyMeta[] }>('https://api.hubapi.com/crm/v3/properties/contacts', { headers: this.headers() }, signal);
      const discovered = (response.data.results ?? []).map<FieldDefinition>((meta) => ({ name: meta.name, type: mapPropertyType(meta), nullable: true }));
      if (discovered.length > 0) {
        fields = discoverFields([...declared, ...discovered], []);
        sampleSize = discovered.length;
      }
    } catch {
      // Property metadata requires an extra scope; the declared fields remain authoritative.
    }
    return { source: this.source, stream, fields, sampleSize, version: schemaVersion(fields) };
  }

  async *extract(request: ExtractRequest): AsyncIterable<ExtractedPage<HubSpotContact>> {
    this.assertStream(request.stream);
    if (request.mode === 'full') {
      yield* this.extractFull(request);
      return;
    }
    yield* this.extractIncremental(request);
  }

  private async *extractFull(request: ExtractRequest): AsyncIterable<ExtractedPage<HubSpotContact>> {
    let after = request.checkpoint?.cursor ?? undefined;
    let pages = request.checkpoint?.pages ?? 0;
    do {
      const search = new URLSearchParams({ limit: String(request.pageSize), properties: CONTACT_PROPERTIES.join(',') });
      if (after) search.set('after', after);
      const response = await this.http.json<SearchResponse>(`${LIST_URL}?${search}`, { headers: this.headers() }, request.signal);
      const records = response.data.results ?? [];
      const next = response.data.paging?.next?.after;
      pages += 1;
      // A full sync sets the watermark to the start of this run (minus the safety lag). Anything
      // modified after that instant is re-read by the next incremental run, so records that change
      // while the backfill is in progress are never lost.
      const watermark = next ? null : new Date(request.now.getTime() - this.safetyLag(request)).toISOString();
      yield {
        records,
        checkpoint: { cursor: next ?? null, pages, watermark, windowStart: null, windowEnd: null },
        hasMore: Boolean(next),
      };
      after = next;
    } while (after);
  }

  private async *extractIncremental(request: ExtractRequest): AsyncIterable<ExtractedPage<HubSpotContact>> {
    const previous = request.checkpoint?.watermark ? new Date(request.checkpoint.watermark) : null;
    const window = request.checkpoint?.windowStart && request.checkpoint.windowEnd
      ? { start: new Date(request.checkpoint.windowStart), end: new Date(request.checkpoint.windowEnd) }
      : computeIncrementalWindow({ watermark: previous, now: request.now, overlapMs: this.overlap(request), safetyLagMs: this.safetyLag(request) });

    let after = request.checkpoint?.cursor ?? undefined;
    let pages = request.checkpoint?.pages ?? 0;
    do {
      const body = {
        filterGroups: [
          {
            filters: [
              { propertyName: 'lastmodifieddate', operator: 'GT', value: String(window.start.getTime()) },
              { propertyName: 'lastmodifieddate', operator: 'LTE', value: String(window.end.getTime()) },
            ],
          },
        ],
        properties: CONTACT_PROPERTIES,
        limit: request.pageSize,
        sorts: [{ propertyName: 'lastmodifieddate', direction: 'ASCENDING' }],
        ...(after ? { after } : {}),
      };
      const response = await this.http.json<SearchResponse>(SEARCH_URL, { method: 'POST', headers: this.headers(), body: JSON.stringify(body) }, request.signal);
      const records = response.data.results ?? [];
      const next = response.data.paging?.next?.after;
      pages += 1;
      const checkpoint: StreamCheckpoint = {
        cursor: next ?? null,
        pages,
        windowStart: window.start.toISOString(),
        windowEnd: window.end.toISOString(),
        // The watermark advances only on the final page, so a crash mid-window can never skip
        // records: the next run re-reads the same window from the persisted cursor/window.
        watermark: next ? (previous ? previous.toISOString() : null) : window.end.toISOString(),
      };
      await this.http.respectRateLimit(response.headers, request.signal);
      const info = parseRateLimit(response.headers);
      if (info.remaining !== null && info.remaining <= 1) await sleep(info.retryAfterMs ?? 250, request.signal);
      yield { records, checkpoint, hasMore: Boolean(next) };
      after = next;
    } while (after);
  }

  normalize(record: HubSpotContact, stream: string): UnifiedInput {
    this.assertStream(stream);
    return normalizeHubSpot(record);
  }

  classifyError(error: unknown): ErrorClass {
    if (classifyCheckpointError(error)) return 'invalid_checkpoint';
    if (error instanceof ConnectorError) return error.errorClass;
    return 'transient';
  }

  rateLimitDelayMs(headers: Headers): number | null {
    return parseRateLimit(headers).retryAfterMs;
  }

  private overlap(request: ExtractRequest): number {
    return this.options.overlapMs ?? 5 * 60_000;
  }

  private safetyLag(request: ExtractRequest): number {
    return this.options.safetyLagMs ?? 60_000;
  }

  private assertStream(stream: string): void {
    if (!this.streams.some((definition) => definition.name === stream)) {
      throw new ConnectorError(this.source, `Unknown HubSpot stream "${stream}"`, 400, undefined, 'permanent');
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    setTimeout(resolve, ms);
  });
}
