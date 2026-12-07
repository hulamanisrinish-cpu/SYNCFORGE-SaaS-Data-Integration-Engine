import type { Knex } from 'knex';
import type { RecordQuery } from '../../types/domain';
import { parseJsonColumn } from '../../utils/json';

const columns = { sourceUpdatedAt: 'source_updated_at', createdAt: 'created_at', name: 'name', amount: 'amount', status: 'status' } as const;

const shape = (row: Record<string, unknown>) => ({
  id: Number(row.id),
  source: row.source,
  stream: row.stream,
  sourceId: row.source_id,
  recordType: row.record_type,
  name: row.name,
  email: row.email,
  title: row.title,
  amount: row.amount === null ? null : String(row.amount),
  status: row.status,
  sourceUpdatedAt: row.source_updated_at,
  schemaVersion: row.schema_version ?? null,
  isDeleted: Boolean(row.is_deleted),
  deletedAt: row.deleted_at ?? null,
      rawData: parseJsonColumn<unknown>(row.raw_data, null),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export class RecordRepository {
  constructor(private readonly db: Knex) {}

  async list(query: RecordQuery) {
    const filter = (builder: Knex.QueryBuilder) => {
      if (!query.includeDeleted) builder.where('is_deleted', false);
      if (query.source) builder.where('source', query.source);
      if (query.recordType) builder.where('record_type', query.recordType);
      if (query.status) builder.where('status', query.status);
      const search = query.search;
      if (search) {
        builder.where((nested) => {
          for (const column of ['name', 'email', 'title', 'source_id']) {
            nested.orWhereRaw("LOCATE(LOWER(?), LOWER(COALESCE(??, ''))) > 0", [search, column]);
          }
        });
      }
    };
    const filtered = this.db('unified_records');
    filter(filtered);
    const rowsQuery = filtered
      .clone()
      .select('*')
      .orderBy(columns[query.sortBy], query.sortOrder)
      .orderBy('id', query.sortOrder)
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    const countQuery = filtered.clone().clearSelect().clearOrder().count<{ total: string | number }[]>({ total: '*' }).first();
    const [rows, count] = await Promise.all([rowsQuery, countQuery]);
    const total = Number(count?.total ?? 0);
    return { data: (rows as Array<Record<string, unknown>>).map(shape), pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } };
  }

  async find(id: number) {
    const row = await this.db('unified_records').where({ id }).first();
    return row ? shape(row) : null;
  }
}
