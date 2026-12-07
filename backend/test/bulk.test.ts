import test from 'node:test';
import assert from 'node:assert/strict';
import { BATCH_SIZE, chunk, dedupeByIdentity, partitionStale } from '../src/database/bulk';
import { dedupeKeyFor, retryBackoffMs } from '../src/queue/job.repository';
import type { UnifiedInput } from '../src/types/domain';

const record = (id: string, updatedAt: string): UnifiedInput => ({
  source: 'hubspot',
  stream: 'contacts',
  sourceId: id,
  recordType: 'contact',
  name: null,
  email: null,
  title: null,
  amount: null,
  status: 'active',
  sourceUpdatedAt: new Date(updatedAt),
  rawData: {},
  isDeleted: false,
});

test('duplicate identities collapse to the newest source version', () => {
  const deduped = dedupeByIdentity([record('1', '2026-07-12T10:00:00Z'), record('1', '2026-07-12T11:00:00Z'), record('2', '2026-07-12T09:00:00Z')]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped.find((item) => item.sourceId === '1')?.sourceUpdatedAt.toISOString(), '2026-07-12T11:00:00.000Z');
});

test('stale records never move a destination row backwards', () => {
  const existing = new Map([['1', new Date('2026-07-12T12:00:00Z')]]);
  const { fresh, stale } = partitionStale([record('1', '2026-07-12T11:00:00Z'), record('1', '2026-07-12T12:00:00Z'), record('2', '2026-01-01T00:00:00Z')], existing);
  assert.equal(stale, 1);
  assert.deepEqual(fresh.map((item) => item.sourceId), ['1', '2']);
});

test('batch sizing stays bounded and deterministic', () => {
  const items = Array.from({ length: BATCH_SIZE * 2 + 1 }, (_, index) => index);
  const batches = chunk(items);
  assert.equal(batches.length, 3);
  assert.equal(batches[0]?.length, BATCH_SIZE);
  assert.equal(batches[2]?.length, 1);
  assert.deepEqual(chunk([], 10), []);
});

test('job dedupe keys are order-insensitive and source-specific', () => {
  assert.equal(dedupeKeyFor(['payments', 'hubspot']), dedupeKeyFor(['hubspot', 'payments', 'payments']));
  assert.notEqual(dedupeKeyFor(['payments']), dedupeKeyFor(['payments', 'hubspot']));
});

test('retry backoff grows exponentially and is capped', () => {
  assert.equal(retryBackoffMs(1), 1000);
  assert.equal(retryBackoffMs(2), 2000);
  assert.equal(retryBackoffMs(3), 4000);
  assert.equal(retryBackoffMs(20), 60_000);
});
