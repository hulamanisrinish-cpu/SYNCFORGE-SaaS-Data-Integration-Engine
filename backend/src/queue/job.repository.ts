import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { Source } from '../types/domain';
import { parseJsonColumn } from '../utils/json';
import { truncate } from '../utils/text';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export const jobStatuses: readonly JobStatus[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];

export interface SyncJob {
  id: string;
  dedupeKey: string;
  sources: Source[];
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  runAfter: string;
  lockedBy: string | null;
  leaseExpiresAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  lastError: string | null;
  result: unknown;
  cancelRequested: boolean;
  requestedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

const shape = (row: Record<string, unknown>): SyncJob => ({
  id: String(row.id),
  dedupeKey: String(row.dedupe_key),
  sources: parseJsonColumn<Source[]>(row.sources, []),
  status: row.status as JobStatus,
  attempts: Number(row.attempts),
  maxAttempts: Number(row.max_attempts),
  runAfter: iso(row.run_after),
  lockedBy: (row.locked_by as string | null) ?? null,
  leaseExpiresAt: row.lease_expires_at ? iso(row.lease_expires_at) : null,
  startedAt: row.started_at ? iso(row.started_at) : null,
  completedAt: row.completed_at ? iso(row.completed_at) : null,
  lastError: (row.last_error as string | null) ?? null,
  result: parseJsonColumn<unknown>(row.result, null),
  cancelRequested: Boolean(row.cancel_requested),
  requestedBy: (row.requested_by as string | null) ?? null,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

const iso = (value: unknown): string => {
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
};

export function dedupeKeyFor(sources: Source[]): string {
  const canonical = [...new Set(sources)].sort().join(',');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 64);
}

/** Exponential backoff with a ceiling; the worker adds jitter before requeueing. */
export function retryBackoffMs(attempts: number, baseMs = 1_000, maxMs = 60_000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempts - 1));
}

const isDuplicate = (error: unknown): boolean => Boolean(error && typeof error === 'object' && (error as { code?: string }).code === 'ER_DUP_ENTRY');

export class JobRepository {
  constructor(private readonly db: Knex) {}

  /** Idempotent submission: one active job per source set, enforced by a unique column. */
  async enqueue(input: { sources: Source[]; requestedBy?: string; maxAttempts?: number; runAfter?: Date }): Promise<{ job: SyncJob; deduplicated: boolean }> {
    const sources = [...new Set(input.sources)].sort() as Source[];
    const key = dedupeKeyFor(sources);
    const active = await this.db('sync_jobs').where({ active_dedupe_key: key }).first();
    if (active) return { job: shape(active), deduplicated: true };
    const id = randomUUID();
    const now = new Date();
    try {
      await this.db('sync_jobs').insert({
        id,
        dedupe_key: key,
        active_dedupe_key: key,
        sources: JSON.stringify(sources),
        status: 'queued',
        max_attempts: input.maxAttempts ?? 3,
        run_after: input.runAfter ?? now,
        requested_by: input.requestedBy ?? null,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      const row = await this.db('sync_jobs').where({ active_dedupe_key: key }).first();
      if (row) return { job: shape(row), deduplicated: true };
      throw error;
    }
    const row = await this.db('sync_jobs').where({ id }).first();
    return { job: shape(row), deduplicated: false };
  }

  async get(id: string): Promise<SyncJob | null> {
    const row = await this.db('sync_jobs').where({ id }).first();
    return row ? shape(row) : null;
  }

  async list(query: { page: number; pageSize: number; status?: string }) {
    const filter = (builder: Knex.QueryBuilder) => {
      if (query.status) builder.where('status', query.status);
    };
    const rowsQuery = this.db('sync_jobs');
    filter(rowsQuery);
    const countQuery = this.db('sync_jobs');
    filter(countQuery);
    const [rows, count] = await Promise.all([
      rowsQuery.select('*').orderBy('created_at', 'desc').limit(query.pageSize).offset((query.page - 1) * query.pageSize),
      countQuery.count<{ total: string }[]>({ total: '*' }).first(),
    ]);
    const total = Number(count?.total ?? 0);
    return { data: (rows as Array<Record<string, unknown>>).map(shape), pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } };
  }

  async cancel(id: string): Promise<{ job: SyncJob; applied: 'cancelled' | 'cancellation_requested' } | null> {
    const job = await this.get(id);
    if (!job) return null;
    if (job.status === 'queued') {
      await this.db('sync_jobs').where({ id, status: 'queued' }).update({ status: 'cancelled', active_dedupe_key: null, completed_at: new Date(), updated_at: new Date() });
      return { job: (await this.get(id))!, applied: 'cancelled' };
    }
    if (job.status === 'running') {
      await this.db('sync_jobs').where({ id }).update({ cancel_requested: true, updated_at: new Date() });
      return { job: (await this.get(id))!, applied: 'cancellation_requested' };
    }
    return { job, applied: 'cancelled' };
  }

  async retry(id: string): Promise<SyncJob | null> {
    const job = await this.get(id);
    if (!job || !['failed', 'cancelled', 'succeeded'].includes(job.status)) return null;
    const conflict = await this.db('sync_jobs').where({ active_dedupe_key: job.dedupeKey }).first();
    if (conflict) return null;
    await this.db('sync_jobs').where({ id }).update({ status: 'queued', active_dedupe_key: job.dedupeKey, attempts: 0, run_after: new Date(), cancel_requested: false, completed_at: null, last_error: null, updated_at: new Date() });
    return this.get(id);
  }

  /** Claims one due job atomically. `SKIP LOCKED` makes concurrent workers safe. */
  async claim(workerId: string, leaseMs: number, now = new Date()): Promise<SyncJob | null> {
    return this.db.transaction(async (trx) => {
      const [rows] = await trx.raw(
        `SELECT id FROM sync_jobs
          WHERE status = 'queued' AND run_after <= ?
          ORDER BY run_after ASC, created_at ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
        [now],
      );
      const candidate = (rows as Array<{ id: string }>)[0];
      if (!candidate) return null;
      const startedAt = now;
      await trx('sync_jobs')
        .where({ id: candidate.id })
        .update({
          status: 'running',
          locked_by: workerId,
          locked_at: startedAt,
          lease_expires_at: new Date(startedAt.getTime() + leaseMs),
          attempts: trx.raw('attempts + 1'),
          started_at: trx.raw('COALESCE(started_at, ?)', [startedAt]),
          updated_at: startedAt,
        });
      const row = await trx('sync_jobs').where({ id: candidate.id }).first();
      return row ? shape(row) : null;
    });
  }

  async heartbeat(id: string, workerId: string, leaseMs: number): Promise<void> {
    await this.db('sync_jobs').where({ id, locked_by: workerId }).update({ lease_expires_at: new Date(Date.now() + leaseMs), updated_at: new Date() });
  }

  async succeed(id: string, workerId: string, result: unknown): Promise<void> {
    const now = new Date();
    await this.db('sync_jobs').where({ id, locked_by: workerId }).update({ status: 'succeeded', active_dedupe_key: null, result: JSON.stringify(result), locked_by: null, lease_expires_at: null, completed_at: now, updated_at: now });
  }

  async fail(id: string, workerId: string, error: string, retryable: boolean): Promise<SyncJob | null> {
    const job = await this.get(id);
    if (!job) return null;
    const now = new Date();
    if (retryable && job.attempts < job.maxAttempts) {
      const jitter = Math.round(Math.random() * 250);
      await this.db('sync_jobs').where({ id }).update({
        status: 'queued',
        run_after: new Date(now.getTime() + retryBackoffMs(job.attempts) + jitter),
        active_dedupe_key: job.dedupeKey,
        locked_by: null,
        locked_at: null,
        lease_expires_at: null,
        last_error: truncate(error),
        updated_at: now,
      });
      return this.get(id);
    }
    await this.db('sync_jobs').where({ id }).update({ status: 'failed', active_dedupe_key: null, locked_by: null, lease_expires_at: null, completed_at: now, last_error: truncate(error), updated_at: now });
    return this.get(id);
  }

  /** Returns abandoned leases to the queue so a crashed worker cannot stall the pipeline. */
  async reclaimExpired(now = new Date()): Promise<number> {
    const result = await this.db('sync_jobs')
      .where({ status: 'running' })
      .where('lease_expires_at', '<', now)
      .update({ status: 'queued', active_dedupe_key: this.db.ref('dedupe_key'), locked_by: null, locked_at: null, lease_expires_at: null, last_error: 'worker lease expired', updated_at: now });
    return Number(result ?? 0);
  }

  async isCancelRequested(id: string): Promise<boolean> {
    const row = await this.db('sync_jobs').where({ id }).first('cancel_requested');
    return Boolean(row?.cancel_requested);
  }

  async markCancelled(id: string, workerId: string): Promise<void> {
    const now = new Date();
    await this.db('sync_jobs').where({ id, locked_by: workerId }).update({ status: 'cancelled', active_dedupe_key: null, locked_by: null, lease_expires_at: null, completed_at: now, updated_at: now });
  }

  async depth(): Promise<Record<string, number>> {
    const rows = await this.db('sync_jobs').select('status').count({ count: '*' }).groupBy('status');
    const depth: Record<string, number> = { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
    for (const row of rows as Array<{ status: string; count: string | number }>) depth[row.status] = Number(row.count);
    return depth;
  }

  async hasActive(): Promise<boolean> {
    const row = await this.db('sync_jobs').whereIn('status', ['queued', 'running']).first('id');
    return Boolean(row);
  }
}
