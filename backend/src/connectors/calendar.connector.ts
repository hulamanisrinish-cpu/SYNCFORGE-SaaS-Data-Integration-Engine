import { google, type calendar_v3 } from 'googleapis';
import type { AppEnv } from '../config/env';
import { loadEnv } from '../config/env';
import { GoogleOAuthService } from '../services/google-oauth.service';
import { normalizeCalendar } from '../normalizers';
import type { UnifiedInput } from '../types/domain';
import { ConnectorError } from './errors';
import { discoverFields, schemaVersion, type Connector, type ErrorClass, type ExtractRequest, type ExtractedPage, type StreamDefinition, type StreamSchema } from './sdk';
import { classifyCheckpointError } from './watermark';

export type CalendarEvent = calendar_v3.Schema$Event;

export const CALENDAR_STREAM: StreamDefinition = {
  name: 'events',
  label: 'Calendar events',
  recordType: 'event',
  supportsIncremental: true,
  /**
   * Google issues `nextPageToken` values that are only meaningful inside the request chain that
   * produced them, and a `nextSyncToken` that is only returned on the final page. Persisting a
   * page token as a durable checkpoint is therefore unsafe, so this stream commits its checkpoint
   * once the run completes. Pages are still written individually and idempotently.
   */
  checkpointStrategy: 'run',
  primaryKey: 'id',
};

export interface CalendarOptions {
  env?: AppEnv;
  /** Injected for tests: a pre-authenticated calendar client. */
  client?: calendar_v3.Calendar;
}

export class CalendarConnector implements Connector<CalendarEvent> {
  readonly source = 'calendar' as const;
  readonly streams = [CALENDAR_STREAM] as const;
  private readonly options: CalendarOptions;

  constructor(options: CalendarOptions = {}) {
    this.options = options;
  }

  private env(): AppEnv {
    return this.options.env ?? loadEnv();
  }

  private calendar(): calendar_v3.Calendar {
    if (this.options.client) return this.options.client;
    const env = this.env();
    if (!env.GOOGLE_CALENDAR_ID) throw new ConnectorError(this.source, 'GOOGLE_CALENDAR_ID is not configured', 400, undefined, 'permanent');
    if (!env.GOOGLE_REFRESH_TOKEN) throw new ConnectorError(this.source, 'GOOGLE_REFRESH_TOKEN is not configured; complete /auth/google', 401, undefined, 'auth');
    const auth = new GoogleOAuthService(env).client();
    auth.setCredentials({ refresh_token: env.GOOGLE_REFRESH_TOKEN });
    return google.calendar({ version: 'v3', auth });
  }

  async validateConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const calendar = this.calendar();
      await calendar.events.list({ calendarId: this.env().GOOGLE_CALENDAR_ID ?? 'primary', maxResults: 1 });
      return { ok: true, message: 'Google Calendar reachable' };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'Calendar validation failed' };
    }
  }

  async discoverSchema(stream: string): Promise<StreamSchema> {
    this.assertStream(stream);
    const fields = discoverFields(
      [
        { name: 'id', type: 'string', nullable: false },
        { name: 'summary', type: 'string', nullable: true },
        { name: 'status', type: 'string', nullable: false },
        { name: 'updated', type: 'timestamp', nullable: true },
        { name: 'start', type: 'object', nullable: true },
        { name: 'end', type: 'object', nullable: true },
        { name: 'attendees', type: 'object', nullable: true },
      ],
      [],
    );
    return { source: this.source, stream, fields, sampleSize: 0, version: schemaVersion(fields) };
  }

  async *extract(request: ExtractRequest): AsyncIterable<ExtractedPage<CalendarEvent>> {
    this.assertStream(request.stream);
    const calendar = this.calendar();
    const syncToken = request.mode === 'incremental' ? request.checkpoint?.syncToken ?? undefined : undefined;
    let pageToken = request.checkpoint?.cursor ?? undefined;
    for (;;) {
      const response = await calendar.events.list({
        calendarId: this.env().GOOGLE_CALENDAR_ID ?? 'primary',
        maxResults: request.pageSize,
        singleEvents: true,
        showDeleted: true,
        pageToken,
        ...(syncToken ? { syncToken } : {}),
      });
      const body = response.data;
      pageToken = body.nextPageToken ?? undefined;
      const records = (body.items ?? []) as CalendarEvent[];
      const hasMore = Boolean(pageToken);
      yield {
        records,
        checkpoint: {
          syncToken: hasMore ? request.checkpoint?.syncToken ?? null : body.nextSyncToken ?? request.checkpoint?.syncToken ?? null,
          cursor: hasMore ? pageToken ?? null : null,
          // A full backfill re-reads from the start of this run on the next incremental pass.
          watermark: hasMore ? request.checkpoint?.watermark ?? null : request.mode === 'full' ? new Date(request.now.getTime() - 60_000).toISOString() : request.checkpoint?.watermark ?? null,
          windowStart: null,
          windowEnd: null,
        },
        hasMore,
      };
      if (!hasMore) return;
    }
  }

  normalize(record: CalendarEvent, stream: string): UnifiedInput {
    this.assertStream(stream);
    return normalizeCalendar(record);
  }

  classifyError(error: unknown): ErrorClass {
    if (classifyCheckpointError(error)) return 'invalid_checkpoint';
    const status = (error as { response?: { status?: number }; code?: number } | null)?.response?.status ?? (error as { code?: number } | null)?.code;
    if (status === 410) return 'invalid_checkpoint';
    if (status === 401) return 'auth';
    if (status === 403) return 'permission';
    if (status === 429) return 'rate_limited';
    if (status && status >= 500) return 'transient';
    if (error instanceof ConnectorError) return error.errorClass;
    return 'transient';
  }

  private assertStream(stream: string): void {
    if (!this.streams.some((definition) => definition.name === stream)) {
      throw new ConnectorError(this.source, `Unknown Calendar stream "${stream}"`, 400, undefined, 'permanent');
    }
  }
}
