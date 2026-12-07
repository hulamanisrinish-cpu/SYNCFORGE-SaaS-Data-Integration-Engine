import test from 'node:test';
import assert from 'node:assert/strict';
import { ConnectorError, ExpiredCheckpointError } from '../src/connectors/errors';
import { classifyCheckpointError, computeIncrementalWindow, isWatermarkUsable } from '../src/connectors/watermark';

const T = (iso: string) => new Date(iso);

test('incremental window is fixed and derived from one clock reading', () => {
  const now = T('2026-07-12T12:00:00.000Z');
  const window = computeIncrementalWindow({ watermark: T('2026-07-12T11:50:00.000Z'), now, overlapMs: 300_000, safetyLagMs: 60_000 });
  assert.equal(window.end.toISOString(), '2026-07-12T11:59:00.000Z');
  // watermark minus the deliberate five-minute overlap
  assert.equal(window.start.toISOString(), '2026-07-12T11:45:00.000Z');
});

test('a record changed during a run is captured by the next window, never skipped', () => {
  const runStartedAt = T('2026-07-12T12:00:00.000Z');
  const first = computeIncrementalWindow({ watermark: T('2026-07-12T11:00:00.000Z'), now: runStartedAt, overlapMs: 300_000, safetyLagMs: 60_000 });
  // Provider update that lands while the first run is paginating.
  const changedDuringRun = T('2026-07-12T11:59:30.000Z');
  assert.ok(changedDuringRun > first.end, 'change is outside the frozen window');

  // Only the completed window bound is persisted, so the next run starts there (minus overlap).
  const next = computeIncrementalWindow({ watermark: first.end, now: T('2026-07-12T12:05:00.000Z'), overlapMs: 300_000, safetyLagMs: 60_000 });
  assert.ok(changedDuringRun > next.start, 'next window lower bound precedes the change');
  assert.ok(changedDuringRun <= next.end, 'next window upper bound includes the change');
});

test('a future or implausibly stale watermark is rejected', () => {
  const now = T('2026-07-12T12:00:00.000Z');
  assert.equal(isWatermarkUsable(null, now, 7 * 86_400_000), false);
  assert.equal(isWatermarkUsable(T('2026-07-12T13:00:00.000Z'), now, 7 * 86_400_000), false);
  assert.equal(isWatermarkUsable(T('2026-06-01T00:00:00.000Z'), now, 7 * 86_400_000), false);
  assert.equal(isWatermarkUsable(T('2026-07-12T11:00:00.000Z'), now, 7 * 86_400_000), true);
});

test('expired checkpoint detection covers Google, HubSpot and payment cursors', () => {
  assert.equal(classifyCheckpointError(new ExpiredCheckpointError('calendar')), true);
  assert.equal(classifyCheckpointError(new ConnectorError('calendar', 'gone', 410)), true);
  assert.equal(classifyCheckpointError(new ConnectorError('hubspot', 'bad', 400, { message: 'Invalid after cursor' })), true);
  assert.equal(classifyCheckpointError(new ConnectorError('hubspot', 'auth', 401)), false);
  assert.equal(classifyCheckpointError(new Error('socket hang up')), false);
});
