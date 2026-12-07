import type { Knex } from 'knex';
import { parseJsonColumn } from '../../utils/json';

interface CountRow {
  source: string;
  count: string | number;
}
interface SumRow {
  source: string;
  total: string | number | null;
}

/** Aggregated in three queries instead of three correlated subqueries per source row. */
export class StatusRepository {
  constructor(private readonly db: Knex) {}

  async getAll() {
    const [states, streams, records, failures, retries] = await Promise.all([
      this.db('sync_state').select('*').orderBy('source'),
      this.db('stream_state').select('*').orderBy('source'),
      this.db('unified_records').where('is_deleted', false).groupBy('source').select('source').count({ count: '*' }),
      this.db('sync_logs').where('status', 'failed').groupBy('source').select('source').count({ count: '*' }),
      this.db('sync_logs').groupBy('source').select('source').sum({ total: 'retry_count' }),
    ]);
    const recordCounts = new Map((records as CountRow[]).map((row) => [row.source, Number(row.count)]));
    const failureCounts = new Map((failures as CountRow[]).map((row) => [row.source, Number(row.count)]));
    const retryCounts = new Map((retries as SumRow[]).map((row) => [row.source, Number(row.total ?? 0)]));
    return (states as Array<Record<string, unknown>>).map((state) => {
      const source = String(state.source);
      return {
        source,
        status: state.last_status,
        lastSyncAt: state.last_sync_at,
        records: recordCounts.get(source) ?? 0,
        failures: failureCounts.get(source) ?? 0,
        retryCount: retryCounts.get(source) ?? 0,
        cursor: state.cursor,
        syncToken: state.sync_token,
        watermark: state.watermark,
        error: state.last_error,
        streams: (streams as Array<Record<string, unknown>>)
          .filter((stream) => stream.source === source)
          .map((stream) => ({
            stream: stream.stream,
            status: stream.last_status,
            lastSyncAt: stream.last_sync_at,
            cursor: stream.cursor,
            syncToken: stream.sync_token,
            watermark: stream.watermark,
            checkpoint: parseJsonColumn<Record<string, unknown> | null>(stream.checkpoint, null),
          })),
      };
    });
  }
}
