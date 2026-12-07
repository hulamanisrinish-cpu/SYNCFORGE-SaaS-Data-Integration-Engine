import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { SyncRepository } from '../../src/database/repositories/sync.repository';
import { JobRepository } from '../../src/queue/job.repository';
import { LockRepository } from '../../src/queue/locks';
import type { UnifiedInput } from '../../src/types/domain';

const connection = {
  host: process.env.TEST_DB_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT ?? 3307),
  database: process.env.TEST_DB_NAME ?? 'syncforge',
  user: process.env.TEST_DB_USER ?? 'syncforge',
  password: process.env.TEST_DB_PASSWORD ?? 'syncforge_local',
};

let db: Knex;

const record = (id: string, updatedAt: string): UnifiedInput => ({
  source: 'github',
  stream: 'issues',
  sourceId: id,
  recordType: 'issue',
  name: 'octocat',
  email: null,
  title: `Issue ${id}`,
  amount: null,
  status: 'open',
  sourceUpdatedAt: new Date(updatedAt),
  rawData: { id: Number(id), number: Number(id), title: `Issue ${id}`, state: 'open', updated_at: updatedAt },
  isDeleted: false,
});

before(async () => {
  db = knex({
    client: 'mysql2',
    connection,
    pool: { min: 1, max: 6 },
  });
  await db.raw('SELECT 1');
  await db.migrate.latest({ directory: path.resolve(__dirname, '../../src/database/migrations'), extension: 'ts' });
});

after(async () => {
  await db.destroy();
});

beforeEach(async () => {
  for (const table of ['unified_records', 'github_records', 'sync_logs', 'sync_run_records', 'sync_jobs', 'sync_locks', 'stream_schemas', 'data_validation_errors', 'audit_log']) {
    await db(table).del();
  }
  await db('stream_state').update({ cursor: null, sync_token: null, watermark: null, checkpoint: null, last_sync_at: null, last_status: 'never_synced', last_error: null });
});

test('bulk persistence writes one row per identity and records exact counts', async () => {
  const repository = new SyncRepository(db);
  const records = Array.from({ length: 1_000 }, (_, index) => record(String(index + 1), '2026-07-12T10:00:00.000Z'));
  const first = await repository.persistPage({ runId: 'run-bulk', source: 'github', stream: 'issues', records, checkpoint: null, deletedIds: [], schemaVersion: 'v1' });
  assert.deepEqual(first, { inserted: 1_000, updated: 0, deleted: 0 });
  assert.equal(Number((await db('unified_records').count<{ total: string }[]>({ total: '*' }).first())?.total), 1_000);
  assert.equal(Number((await db('github_records').count<{ total: string }[]>({ total: '*' }).first())?.total), 1_000);

  const second = await repository.persistPage({ runId: 'run-bulk', source: 'github', stream: 'issues', records, checkpoint: null, deletedIds: [], schemaVersion: 'v1' });
  assert.deepEqual(second, { inserted: 0, updated: 1_000, deleted: 0 });
  assert.equal(Number((await db('unified_records').count<{ total: string }[]>({ total: '*' }).first())?.total), 1_000);
});

test('a stale page cannot regress the unified row or the provider row', async () => {
  const repository = new SyncRepository(db);
  await repository.persistPage({ runId: 'run-stale', source: 'github', stream: 'issues', records: [record('1', '2026-07-12T12:00:00.000Z')], checkpoint: null, deletedIds: [], schemaVersion: 'v1' });
  const applied = await repository.persistPage({ runId: 'run-stale', source: 'github', stream: 'issues', records: [record('1', '2026-07-12T09:00:00.000Z')], checkpoint: null, deletedIds: [], schemaVersion: 'v1' });
  assert.deepEqual(applied, { inserted: 0, updated: 0, deleted: 0 });
  const unified = await db('unified_records').where({ source: 'github', source_id: '1' }).first();
  const provider = await db('github_records').where({ source_id: '1' }).first();
  assert.equal(new Date(unified.source_updated_at).toISOString(), '2026-07-12T12:00:00.000Z');
  assert.equal(new Date(provider.source_updated_at).toISOString(), '2026-07-12T12:00:00.000Z');
});

test('checkpoint and page data commit in the same transaction', async () => {
  const repository = new SyncRepository(db);
  await repository.persistPage({
    runId: 'run-cp',
    source: 'github',
    stream: 'issues',
    records: [record('1', '2026-07-12T10:00:00.000Z')],
    checkpoint: { cursor: 'page-2', windowStart: '2026-07-12T09:00:00.000Z', windowEnd: '2026-07-12T11:00:00.000Z', watermark: '2026-07-12T08:00:00.000Z' },
    deletedIds: [],
    schemaVersion: 'v1',
  });
  const state = await db('stream_state').where({ source: 'github', stream: 'issues' }).first();
  assert.equal(state.cursor, 'page-2');
  const checkpoint = typeof state.checkpoint === 'string' ? JSON.parse(state.checkpoint) : state.checkpoint;
  assert.equal(checkpoint.windowEnd, '2026-07-12T11:00:00.000Z');
  assert.equal(Number((await db('sync_run_records').count<{ total: string }[]>({ total: '*' }).first())?.total), 1);
});

test('a completed full sync tombstones unseen records and clears its sighting set', async () => {
  const repository = new SyncRepository(db);
  await repository.persistPage({ runId: 'run-del', source: 'github', stream: 'issues', records: [record('1', '2026-07-12T10:00:00.000Z'), record('2', '2026-07-12T10:00:00.000Z')], checkpoint: null, deletedIds: [], schemaVersion: 'v1' });
  const complete = await repository.completeRun({ runId: 'run-del', source: 'github', stream: 'issues', checkpoint: { cursor: null, watermark: '2026-07-12T11:00:00.000Z' }, mode: 'full' });
  assert.equal(complete.deleted, 0);
  assert.equal(Number((await db('sync_run_records').where({ run_id: 'run-del' }).count<{ total: string }[]>({ total: '*' }).first())?.total), 0);

  await repository.persistPage({ runId: 'run-del-2', source: 'github', stream: 'issues', records: [record('1', '2026-07-12T10:00:00.000Z')], checkpoint: null, deletedIds: [], schemaVersion: 'v1' });
  const second = await repository.completeRun({ runId: 'run-del-2', source: 'github', stream: 'issues', checkpoint: { cursor: null }, mode: 'full' });
  assert.equal(second.deleted, 1);
  const tombstone = await db('unified_records').where({ source: 'github', source_id: '2' }).first();
  assert.equal(Boolean(tombstone.is_deleted), true);
  assert.equal(tombstone.status, 'deleted');
  assert.ok(tombstone.deleted_at);
});

test('an incremental completion does not reconcile deletions', async () => {
  const repository = new SyncRepository(db);
  await repository.persistPage({ runId: 'run-inc', source: 'github', stream: 'issues', records: [record('1', '2026-07-12T10:00:00.000Z'), record('2', '2026-07-12T10:00:00.000Z')], checkpoint: null, deletedIds: [], schemaVersion: 'v1' });
  const result = await repository.completeRun({ runId: 'run-inc', source: 'github', stream: 'issues', checkpoint: { cursor: null }, mode: 'incremental' });
  assert.equal(result.deleted, 0);
  assert.equal(Boolean((await db('unified_records').where({ source_id: '2' }).first()).is_deleted), false);
});

test('queue submission is idempotent and a job is claimed by exactly one worker', async () => {
  const jobs = new JobRepository(db);
  const first = await jobs.enqueue({ sources: ['payments', 'github'], requestedBy: 'test' });
  const duplicate = await jobs.enqueue({ sources: ['github', 'payments'], requestedBy: 'test' });
  assert.equal(first.deduplicated, false);
  assert.equal(duplicate.deduplicated, true);
  assert.equal(duplicate.job.id, first.job.id);

  const [a, b] = await Promise.all([jobs.claim('worker-a', 60_000), jobs.claim('worker-b', 60_000)]);
  const claimed = [a, b].filter(Boolean);
  assert.equal(claimed.length, 1, 'SKIP LOCKED prevents double execution');
  assert.equal(claimed[0]?.id, first.job.id);
  assert.equal(claimed[0]?.attempts, 1);
});

test('failed jobs are requeued with backoff, then exhaust their attempts', async () => {
  const jobs = new JobRepository(db);
  const { job } = await jobs.enqueue({ sources: ['payments'], maxAttempts: 2 });
  const claimed = await jobs.claim('worker-a', 60_000);
  assert.ok(claimed);
  const requeued = await jobs.fail(job.id, 'worker-a', 'temporary outage', true);
  assert.equal(requeued?.status, 'queued');
  await db('sync_jobs').where({ id: job.id }).update({ run_after: new Date(Date.now() - 1000) });
  await jobs.claim('worker-a', 60_000);
  const terminal = await jobs.fail(job.id, 'worker-a', 'temporary outage', true);
  assert.equal(terminal?.status, 'failed');
});

test('expired worker leases are reclaimed', async () => {
  const jobs = new JobRepository(db);
  const { job } = await jobs.enqueue({ sources: ['calendar'] });
  await jobs.claim('dead-worker', 1_000);
  await db('sync_jobs').where({ id: job.id }).update({ lease_expires_at: new Date(Date.now() - 60_000) });
  const reclaimed = await jobs.reclaimExpired();
  assert.equal(reclaimed, 1);
  assert.equal((await jobs.get(job.id))?.status, 'queued');
});

test('source locks exclude other workers and expire', async () => {
  const locks = new LockRepository(db);
  assert.equal(await locks.acquire('source:github', 'worker-a', 60_000), true);
  assert.equal(await locks.acquire('source:github', 'worker-b', 60_000), false);
  await db('sync_locks').where({ source: 'source:github' }).update({ expires_at: new Date(Date.now() - 1000) });
  assert.equal(await locks.acquire('source:github', 'worker-b', 60_000), true);
  await locks.release('source:github', 'worker-b');
  assert.equal(await locks.acquire('source:github', 'worker-a', 60_000), true);
});
