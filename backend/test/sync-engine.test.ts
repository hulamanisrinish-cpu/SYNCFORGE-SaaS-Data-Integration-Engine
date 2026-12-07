import test from 'node:test';
import assert from 'node:assert/strict';
import type { Connector, ExtractedPage, ExtractRequest, StreamSchema } from '../src/connectors/sdk';
import type { CompleteRunInput, PersistPageInput, SchemaRecordInput, SyncStore, ValidationErrorInput } from '../src/synchronization/types';
import { faultInjector } from '../src/synchronization/faults';
import { SyncEngine } from '../src/synchronization/sync-engine';
import type { FieldDefinition } from '../src/connectors/sdk';
import type { Source, StreamState, UnifiedInput } from '../src/types/domain';

const record = (id: string, updatedAt = '2026-07-12T10:00:00.000Z'): UnifiedInput => ({
  source: 'payments',
  stream: 'payments',
  sourceId: id,
  recordType: 'payment',
  name: 'Ada',
  email: 'ada@example.com',
  title: null,
  amount: '10.00',
  status: 'succeeded',
  sourceUpdatedAt: new Date(updatedAt),
  rawData: { id },
  isDeleted: false,
});

const schema = (): StreamSchema => ({
  source: 'payments',
  stream: 'payments',
  fields: [{ name: 'id', type: 'string', nullable: false }] as FieldDefinition[],
  sampleSize: 1,
  version: 'v1',
});

class FakeStore implements SyncStore {
  stateValue: StreamState | null = null;
  pages: PersistPageInput[] = [];
  completions: CompleteRunInput[] = [];
  beginRuns: Array<{ mode: string }> = [];
  validationErrors: ValidationErrorInput[] = [];
  finished: Array<{ status: string; [key: string]: unknown }> = [];
  schemas: SchemaRecordInput[] = [];
  async loadState() {
    return this.stateValue;
  }
  async startLog() {
    return 1;
  }
  async finishLog(_id: number, values: { status: string }) {
    this.finished.push(values as never);
  }
  async beginRun(input: { mode: string }) {
    this.beginRuns.push(input);
  }
  async persistPage(input: PersistPageInput) {
    this.pages.push(input);
    return { inserted: input.records.length, updated: 0, deleted: 0 };
  }
  async completeRun(input: CompleteRunInput) {
    this.completions.push(input);
    return { deleted: 0 };
  }
  async recordValidationErrors(input: ValidationErrorInput[]) {
    this.validationErrors.push(...input);
  }
  async recordSchema(input: SchemaRecordInput) {
    this.schemas.push(input);
    return { version: input.version, changed: false, changes: [] };
  }
}

function connector(overrides: {
  source?: Source;
  strategy?: 'page' | 'run';
  extract: (request: ExtractRequest) => AsyncIterable<ExtractedPage<unknown>>;
  classify?: (error: unknown) => 'transient' | 'invalid_checkpoint' | 'permanent' | 'rate_limited';
}): Connector<never> {
  const source = overrides.source ?? 'payments';
  return {
    source,
    streams: [{ name: 'payments', label: 'Payments', recordType: 'payment', supportsIncremental: true, checkpointStrategy: overrides.strategy ?? 'page', primaryKey: 'id' }],
    async validateConnection() {
      return { ok: true, message: 'ok' };
    },
    async discoverSchema() {
      return { ...schema(), source };
    },
    extract: overrides.extract,
    normalize: (value) => value as UnifiedInput,
    classifyError: overrides.classify ?? (() => 'transient'),
  } as Connector<never>;
}

const engine = (store: FakeStore, delays = [0, 0]) =>
  new SyncEngine(store, { retryDelaysMs: delays, pageSize: 100, sleep: async () => undefined });

test('page checkpoint is persisted with the page data, and retries resume from it', async () => {
  faultInjector.clear();
  const store = new FakeStore();
  store.stateValue = { cursor: 'start', syncToken: null, watermark: new Date('2026-07-12T09:00:00Z'), checkpoint: { cursor: 'start', watermark: '2026-07-12T09:00:00.000Z' }, lastSyncAt: null, lastStatus: 'success', lastError: null };
  let attempt = 0;
  const seenCheckpoints: Array<string | null> = [];
  const testConnector = connector({
    extract: async function* (request) {
      attempt += 1;
      seenCheckpoints.push(request.checkpoint?.cursor ?? null);
      if (attempt === 1) {
        yield { records: [record('1')], checkpoint: { cursor: 'page-2', pages: 1 }, hasMore: true };
        throw Object.assign(new Error('connection reset'), { retryable: true });
      }
      yield { records: [record('2')], checkpoint: { cursor: null, pages: 2, watermark: '2026-07-12T11:59:00.000Z' }, hasMore: false };
    },
  });
  const outcome = await engine(store).run({ jobId: 'job-1', connector: testConnector, stream: 'payments' });

  assert.equal(outcome.retries, 1);
  assert.equal(outcome.fetched, 2, 'the committed page is not counted twice');
  assert.equal(attempt, 2);
  assert.deepEqual(seenCheckpoints, ['start', 'page-2'], 'retry resumes from the last committed page');
  assert.equal(store.pages.length, 2);
  assert.equal(store.pages[0]?.checkpoint?.cursor, 'page-2');
  assert.equal(store.pages[1]?.checkpoint?.watermark, '2026-07-12T11:59:00.000Z');
  assert.equal(store.completions[0]?.checkpoint?.watermark, '2026-07-12T11:59:00.000Z');
  assert.equal(store.finished[0]?.status, 'success');
});

test('an expired checkpoint triggers one full backfill in the same run', async () => {
  faultInjector.clear();
  const store = new FakeStore();
  store.stateValue = { cursor: 'stale', syncToken: null, watermark: new Date('2026-07-12T09:00:00Z'), checkpoint: { cursor: 'stale', watermark: '2026-07-12T09:00:00.000Z' }, lastSyncAt: null, lastStatus: 'success', lastError: null };
  const modes: string[] = [];
  const testConnector = connector({
    classify: (error) => (error instanceof Error && error.message === 'expired' ? 'invalid_checkpoint' : 'transient'),
    extract: async function* (request) {
      modes.push(request.mode);
      if (request.mode === 'incremental') throw new Error('expired');
      yield { records: [record('1')], checkpoint: { cursor: null, pages: 1, watermark: '2026-07-12T11:59:00.000Z' }, hasMore: false };
    },
  });
  const outcome = await engine(store).run({ jobId: 'job-2', connector: testConnector, stream: 'payments' });
  assert.deepEqual(modes, ['incremental', 'full']);
  assert.equal(outcome.fallback, true);
  assert.equal(outcome.mode, 'full');
  assert.equal(store.beginRuns.length, 2, 'run sightings are reset before the backfill');
  assert.equal(store.pages[0]?.records.length, 1);
  assert.equal(store.finished[0]?.fallback, true);
});

test('run-scoped streams do not persist page checkpoints but do commit a final one', async () => {
  faultInjector.clear();
  const store = new FakeStore();
  const testConnector = connector({
    strategy: 'run',
    extract: async function* () {
      yield { records: [record('1')], checkpoint: { cursor: 'page-2' }, hasMore: true };
      yield { records: [record('2')], checkpoint: { syncToken: 'final-token' }, hasMore: false };
    },
  });
  await engine(store).run({ jobId: 'job-3', connector: testConnector, stream: 'payments' });
  assert.deepEqual(store.pages.map((page) => page.checkpoint), [null, null]);
  assert.equal(store.completions[0]?.checkpoint?.syncToken, 'final-token');
});

test('invalid records are reported and skipped without failing the run', async () => {
  faultInjector.clear();
  const store = new FakeStore();
  const bad = { ...record('bad'), sourceUpdatedAt: new Date('not-a-date') };
  const testConnector = connector({
    extract: async function* () {
      yield { records: [record('good'), bad], checkpoint: { cursor: null }, hasMore: false };
    },
  });
  const outcome = await engine(store).run({ jobId: 'job-4', connector: testConnector, stream: 'payments' });
  assert.equal(outcome.fetched, 2);
  assert.equal(store.pages[0]?.records.length, 1);
  assert.equal(store.validationErrors.length, 1);
  assert.equal(store.finished[0]?.status, 'success');
});

test('non-retryable failures are logged and rethrown immediately', async () => {
  faultInjector.clear();
  const store = new FakeStore();
  let calls = 0;
  const testConnector = connector({
    classify: () => 'permanent',
    extract: async function* () {
      calls += 1;
      throw new Error('bad request');
    },
  });
  await assert.rejects(() => engine(store).run({ jobId: 'job-5', connector: testConnector, stream: 'payments' }), /bad request/);
  assert.equal(calls, 1);
  assert.equal(store.finished[0]?.status, 'failed');
});

test('demo fault injection is consumed once and retried', async () => {
  faultInjector.clear();
  faultInjector.arm('payments');
  const store = new FakeStore();
  let calls = 0;
  const testConnector = connector({
    extract: async function* () {
      calls += 1;
      yield { records: [record('1')], checkpoint: { cursor: null }, hasMore: false };
    },
  });
  const outcome = await engine(store).run({ jobId: 'job-6', connector: testConnector, stream: 'payments' });
  // The injected fault fires before the first extraction and is consumed, so only the retry hits
  // the provider.
  assert.equal(calls, 1);
  assert.equal(outcome.retries, 1);
  assert.equal(faultInjector.isArmed('payments'), false);
});
