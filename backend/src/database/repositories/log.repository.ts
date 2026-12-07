import type { Knex } from 'knex';
import type { LogQuery } from '../../types/domain';

const shape = (row: Record<string, unknown>) => ({
  id: Number(row.id),
  jobId: row.job_id,
  source: row.source,
  stream: row.stream ?? 'default',
  mode: row.mode,
  startedAt: row.started_at,
  completedAt: row.completed_at,
  durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
  recordsFetched: Number(row.records_fetched),
  recordsInserted: Number(row.records_inserted),
  recordsUpdated: Number(row.records_updated),
  recordsDeleted: Number(row.records_deleted ?? 0),
  retryCount: Number(row.retry_count),
  fallbackTriggered: Boolean(row.fallback_triggered),
  status: row.status,
  error: row.error,
});

export class LogRepository {
  constructor(private readonly db: Knex) {}

  async list(query: LogQuery) {
    const filter = (builder: Knex.QueryBuilder) => {
      if (query.source) builder.where('source', query.source);
      if (query.status) builder.where('status', query.status);
      if (query.jobId) builder.where('job_id', query.jobId);
    };
    const rowsQuery = this.db('sync_logs');
    filter(rowsQuery);
    const countQuery = this.db('sync_logs');
    filter(countQuery);
    const [rows, count] = await Promise.all([
      rowsQuery.select('*').orderBy('started_at', 'desc').limit(query.pageSize).offset((query.page - 1) * query.pageSize),
      countQuery.count<{ total: string }[]>({ total: '*' }).first(),
    ]);
    const total = Number(count?.total ?? 0);
    return { data: (rows as Array<Record<string, unknown>>).map(shape), pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } };
  }
}
