import type { Knex } from 'knex';
import { diffSchemas, parseCheckpoint, schemaVersion, type FieldDefinition, type StreamCheckpoint } from '../../connectors/sdk';
import { parseJsonColumn } from '../../utils/json';
import type { CompleteRunInput, PersistPageInput, SchemaRecordInput, SyncStore, ValidationErrorInput } from '../../synchronization/types';
import type { Source, StreamState, SyncMode, UnifiedInput } from '../../types/domain';
import { chunk, dedupeByIdentity, partitionStale, toDate } from '../bulk';
import { truncate } from '../../utils/text';

const SOURCE_TABLE: Record<Source, string> = {
  hubspot: 'hubspot_records',
  calendar: 'calendar_records',
  payments: 'payment_records',
  github: 'github_records',
};

const UNIFIED_MERGE = ['stream', 'record_type', 'name', 'email', 'title', 'amount', 'status', 'source_updated_at', 'raw_data', 'schema_version', 'is_deleted', 'deleted_at', 'updated_at'];

type Row = Record<string, unknown>;

const json = (value: unknown): string => JSON.stringify(value ?? null);

/** Provider payloads carry ISO timestamps; MySQL DATETIME columns need a Date (or null). */
const dateOrNull = (value: unknown): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

function unifiedRow(record: UnifiedInput, schemaVersionValue: string | null, now: Date): Row {
  return {
    source: record.source,
    source_id: record.sourceId,
    stream: record.stream,
    record_type: record.recordType,
    name: record.name,
    email: record.email,
    title: record.title,
    amount: record.amount,
    status: record.isDeleted ? 'deleted' : record.status,
    source_updated_at: record.sourceUpdatedAt,
    raw_data: json(record.rawData),
    schema_version: schemaVersionValue,
    is_deleted: record.isDeleted,
    deleted_at: record.isDeleted ? now : null,
    updated_at: now,
  };
}

function providerRow(record: UnifiedInput, now: Date): Row {
  const raw = (record.rawData ?? {}) as Row;
  const base = { source_id: record.sourceId, source_updated_at: record.sourceUpdatedAt, raw_data: json(record.rawData), updated_at: now };
  if (record.source === 'hubspot') {
    const properties = (raw.properties ?? {}) as Record<string, unknown>;
    return { ...base, email: record.email, first_name: properties.firstname ?? null, last_name: properties.lastname ?? null };
  }
  if (record.source === 'calendar') {
    const start = (raw.start ?? {}) as Record<string, unknown>;
    const end = (raw.end ?? {}) as Record<string, unknown>;
    return { ...base, calendar_id: (raw.organizer as Record<string, unknown> | undefined)?.email ?? 'primary', title: record.title, status: record.status, starts_at: dateOrNull(start.dateTime ?? start.date), ends_at: dateOrNull(end.dateTime ?? end.date) };
  }
  if (record.source === 'github') {
    return {
      ...base,
      issue_number: typeof raw.number === 'number' ? raw.number : null,
      title: record.title,
      author: record.name,
      status: record.status,
      html_url: raw.html_url ?? null,
      closed_at: dateOrNull(raw.closed_at),
    };
  }
  return { ...base, customer_name: record.name, email: record.email, amount: record.amount, currency: (raw.currency as string | undefined) ?? 'USD', status: record.status };
}

export class SyncRepository implements SyncStore {
  constructor(private readonly db: Knex) {}

  async loadState(source: Source, stream: string): Promise<StreamState | null> {
    const row = await this.db('stream_state').where({ source, stream }).first();
    if (!row) return null;
    return {
      cursor: row.cursor ?? null,
      syncToken: row.sync_token ?? null,
      watermark: row.watermark ? new Date(row.watermark) : null,
      checkpoint: parseCheckpoint(row.checkpoint),
      lastSyncAt: row.last_sync_at ? new Date(row.last_sync_at) : null,
      lastStatus: row.last_status,
      lastError: row.last_error ?? null,
    };
  }

  async startLog(jobId: string, source: Source, stream: string, mode: SyncMode): Promise<number> {
    const [id] = await this.db('sync_logs').insert({ job_id: jobId, source, stream, mode, started_at: new Date(), status: 'running' });
    await this.db('sync_state').where({ source }).update({ last_status: 'running', last_error: null, updated_at: new Date() });
    return Number(id);
  }

  async finishLog(
    id: number,
    values: {
      source: Source;
      mode: SyncMode;
      status: 'success' | 'failed';
      fetched: number;
      inserted: number;
      updated: number;
      deleted: number;
      retries: number;
      fallback: boolean;
      durationMs: number;
      error?: string;
    },
  ): Promise<void> {
    const completed = new Date();
    await this.db('sync_logs').where({ id }).update({
      completed_at: completed,
      duration_ms: values.durationMs,
      records_fetched: values.fetched,
      records_inserted: values.inserted,
      records_updated: values.updated,
      records_deleted: values.deleted,
      retry_count: values.retries,
      fallback_triggered: values.fallback,
      status: values.status,
      error: values.error ? truncate(values.error) : null,
      updated_at: completed,
    });
    await this.db('sync_state').where({ source: values.source }).update({
      last_status: values.status,
      last_error: values.error ? truncate(values.error) : null,
      ...(values.status === 'success' ? { last_sync_at: completed } : {}),
      updated_at: completed,
    });
  }

  async beginRun(input: { runId: string; source: Source; stream: string; mode: SyncMode }): Promise<void> {
    const now = new Date();
    await this.db.transaction(async (trx) => {
      await trx('sync_run_records').where({ run_id: input.runId }).del();
      await trx('sync_state').where({ source: input.source }).update({ last_status: 'running', last_error: null, updated_at: now });
      await trx('stream_state')
        .insert({ source: input.source, stream: input.stream, last_status: 'running', updated_at: now })
        .onConflict(['source', 'stream'])
        .merge({ last_status: 'running', last_error: null, updated_at: now });
    });
  }

  async persistPage(input: PersistPageInput): Promise<{ inserted: number; updated: number; deleted: number }> {
    const records = dedupeByIdentity(input.records);
    if (records.length === 0 && input.deletedIds.length === 0 && !input.checkpoint) return { inserted: 0, updated: 0, deleted: 0 };
    return this.db.transaction(async (trx) => {
      const counts = await this.upsertUnified(trx, input.source, records, input.schemaVersion);
      await this.upsertProvider(trx, input.source, records);
      const deleted = await this.markDeleted(trx, input.source, input.stream, input.deletedIds);
      if (records.length > 0) {
        for (const batch of chunk(records)) {
          await trx('sync_run_records')
            .insert(batch.map((record) => ({ run_id: input.runId, source: input.source, source_id: record.sourceId })))
            .onConflict(['run_id', 'source_id'])
            .ignore();
        }
      }
      if (input.checkpoint) await this.writeCheckpoint(trx, input.source, input.stream, input.checkpoint);
      return { ...counts, deleted };
    });
  }

  async completeRun(input: CompleteRunInput): Promise<{ deleted: number }> {
    return this.db.transaction(async (trx) => {
      let deleted = 0;
      if (input.mode === 'full') {
        // A completed full backfill is the authoritative set for this stream: anything not seen is a
        // tombstone. The sighting table is bounded by the run and removed immediately afterwards.
        const [result] = await trx.raw(
          `UPDATE unified_records u
             LEFT JOIN sync_run_records s ON s.run_id = ? AND s.source_id = u.source_id
              SET u.is_deleted = 1, u.deleted_at = NOW(3), u.status = 'deleted', u.updated_at = NOW(3)
            WHERE u.source = ? AND u.stream = ? AND u.is_deleted = 0 AND s.source_id IS NULL`,
          [input.runId, input.source, input.stream],
        );
        deleted = Number((result as { affectedRows?: number }).affectedRows ?? 0);
      }
      await trx('sync_run_records').where({ run_id: input.runId }).del();
      if (input.checkpoint) await this.writeCheckpoint(trx, input.source, input.stream, input.checkpoint);
      const now = new Date();
      await trx('stream_state').where({ source: input.source, stream: input.stream }).update({ last_status: 'success', last_sync_at: now, last_error: null, updated_at: now });
      await trx('sync_state').where({ source: input.source }).update({ last_status: 'success', last_sync_at: now, last_error: null, updated_at: now });
      return { deleted };
    });
  }

  async recordValidationErrors(inputs: ValidationErrorInput[]): Promise<void> {
    if (inputs.length === 0) return;
    for (const batch of chunk(inputs, 100)) {
      await this.db('data_validation_errors').insert(
        batch.map((input) => ({ source: input.source, stream: input.stream, source_id: input.sourceId ?? null, job_id: input.jobId, message: input.message, created_at: new Date() })),
      );
    }
  }

  async recordSchema(input: SchemaRecordInput): Promise<{ version: string; changed: boolean; changes: Array<Record<string, unknown>> }> {
    const latest = await this.db('stream_schemas').where({ source: input.source, stream: input.stream }).orderBy('discovered_at', 'desc').first();
    const version = input.version || schemaVersion(input.fields);
    if (latest && latest.version === version) return { version, changed: false, changes: [] };
    // mysql2 returns JSON columns already parsed; TEXT/legacy values arrive as strings.
    const previous = latest ? parseJsonColumn<FieldDefinition[]>(latest.fields, []) : [];
    const changes = latest ? diffSchemas(previous, input.fields) : [];
    await this.db('stream_schemas')
      .insert({ source: input.source, stream: input.stream, version, fields: json(input.fields), sample_size: input.sampleSize, discovered_at: new Date() })
      .onConflict(['source', 'stream', 'version'])
      .ignore();
    return { version, changed: Boolean(latest), changes: changes as Array<Record<string, unknown>> };
  }

  /** Used by webhooks and demo actions: no run, no checkpoint, same idempotent identity rules. */
  async upsertMany(records: UnifiedInput[]): Promise<{ inserted: number; updated: number }> {
    const unique = dedupeByIdentity(records);
    if (unique.length === 0) return { inserted: 0, updated: 0 };
    return this.db.transaction(async (trx) => {
      const counts = await this.upsertUnified(trx, unique[0]!.source, unique, null);
      await this.upsertProvider(trx, unique[0]!.source, unique);
      return counts;
    });
  }

  private async upsertUnified(trx: Knex.Transaction, source: Source, records: UnifiedInput[], schemaVersionValue: string | null): Promise<{ inserted: number; updated: number }> {
    let inserted = 0;
    let updated = 0;
    const now = new Date();
    for (const batch of chunk(records)) {
      const ids = batch.map((record) => record.sourceId);
      const existingRows = await trx('unified_records').where({ source }).whereIn('source_id', ids).select('source_id', 'source_updated_at');
      const existing = new Map<string, Date>((existingRows as Row[]).map((row) => [String(row.source_id), toDate(row.source_updated_at)]));
      const { fresh } = partitionStale(batch, existing);
      if (fresh.length === 0) continue;
      for (const record of fresh) existing.has(record.sourceId) ? (updated += 1) : (inserted += 1);
      const rows = fresh.map((record) => ({ ...unifiedRow(record, schemaVersionValue, now), created_at: now }));
      await trx('unified_records')
        .insert(rows)
        .onConflict(['source', 'source_id'])
        .merge(UNIFIED_MERGE);
    }
    return { inserted, updated };
  }

  private async upsertProvider(trx: Knex.Transaction, source: Source, records: UnifiedInput[]): Promise<void> {
    if (records.length === 0) return;
    const table = SOURCE_TABLE[source];
    const now = new Date();
    for (const batch of chunk(records)) {
      const ids = batch.map((record) => record.sourceId);
      const existingRows = await trx(table).whereIn('source_id', ids).select('source_id', 'source_updated_at');
      const existing = new Map<string, Date>((existingRows as Row[]).map((row) => [String(row.source_id), toDate(row.source_updated_at)]));
      const { fresh } = partitionStale(batch, existing);
      if (fresh.length === 0) continue;
      const rows = fresh.map((record) => ({ ...providerRow(record, now), created_at: now }));
      const merge = Object.keys(rows[0] ?? {}).filter((column) => !['source_id', 'created_at'].includes(column));
      await trx(table).insert(rows).onConflict('source_id').merge(merge);
    }
  }

  private async markDeleted(trx: Knex.Transaction, source: Source, stream: string, deletedIds: string[]): Promise<number> {
    if (deletedIds.length === 0) return 0;
    let affected = 0;
    for (const batch of chunk([...new Set(deletedIds)])) {
      const result = await trx('unified_records')
        .where({ source, stream })
        .whereIn('source_id', batch)
        .where('is_deleted', false)
        .update({ is_deleted: true, deleted_at: new Date(), status: 'deleted', updated_at: new Date() });
      affected += Number(result ?? 0);
    }
    return affected;
  }

  private async writeCheckpoint(trx: Knex.Transaction, source: Source, stream: string, checkpoint: StreamCheckpoint): Promise<void> {
    const now = new Date();
    const cursor = checkpoint.cursor ?? null;
    const syncToken = checkpoint.syncToken ?? null;
    const watermark = checkpoint.watermark ? new Date(checkpoint.watermark) : null;
    await trx('stream_state')
      .insert({
        source,
        stream,
        cursor,
        sync_token: syncToken,
        watermark,
        checkpoint: json(checkpoint),
        last_status: 'running',
        updated_at: now,
      })
      .onConflict(['source', 'stream'])
      .merge({ cursor, sync_token: syncToken, watermark, checkpoint: json(checkpoint), updated_at: now });
    // Denormalised mirror kept for the legacy dashboard fields and backwards-compatible API.
    await trx('sync_state').where({ source }).update({ cursor, sync_token: syncToken, watermark, updated_at: now });
  }
}
