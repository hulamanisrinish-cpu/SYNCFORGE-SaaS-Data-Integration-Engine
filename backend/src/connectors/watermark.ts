import { ConnectorError } from './errors';
import { ExpiredCheckpointError } from './errors';
import type { ErrorClass } from './sdk';

export interface IncrementalWindow {
  /** Inclusive lower bound of the extraction window (watermark minus overlap). */
  start: Date;
  /** Inclusive upper bound. Fixed for the whole run so the window cannot drift. */
  end: Date;
}

export interface WindowOptions {
  /** Persisted watermark = upper bound of the last fully completed window. */
  watermark: Date | null;
  /** Fixed clock for the run (passed down from the engine). */
  now: Date;
  /** Deliberate overlap to capture late-arriving provider updates. */
  overlapMs: number;
  /** Safety lag so provider transactions that commit late are not cut off. */
  safetyLagMs: number;
}

/**
 * Computes a FIXED extraction window.
 *
 * The critical property: `end` is derived from the clock captured once at the start of the run,
 * never from a per-page `new Date()`. Records modified while the run is in progress have
 * `updated_at > end` and are picked up by the next run because the persisted watermark is exactly
 * `end`. The overlap only re-reads a small, idempotent slice; it never skips data.
 */
export function computeIncrementalWindow({ watermark, now, overlapMs, safetyLagMs }: WindowOptions): IncrementalWindow {
  const end = new Date(now.getTime() - Math.max(0, safetyLagMs));
  const base = watermark && watermark.getTime() <= end.getTime() ? watermark : new Date(end.getTime() - 24 * 60 * 60 * 1000);
  const start = new Date(Math.max(0, base.getTime() - Math.max(0, overlapMs)));
  return { start, end };
}

/** True when the persisted watermark cannot safely drive an incremental run (future/stale/invalid). */
export function isWatermarkUsable(watermark: Date | null | undefined, now: Date, maxAgeMs: number): boolean {
  if (!watermark || Number.isNaN(watermark.getTime())) return false;
  if (watermark.getTime() > now.getTime() + 60_000) return false;
  return now.getTime() - watermark.getTime() <= maxAgeMs;
}

/**
 * Interprets provider errors. A checkpoint is expired when the provider rejects the cursor/token
 * (Google 410, HubSpot 400 mentioning a cursor, payment cursor out of range).
 */
export function classifyCheckpointError(error: unknown): boolean {
  if (error instanceof ExpiredCheckpointError) return true;
  if (error instanceof ConnectorError) {
    if (error.status === 410) return true;
    if (error.status === 400 && /cursor|after|sync.?token|invalid/i.test(JSON.stringify(error.body ?? ''))) return true;
  }
  return false;
}

export function errorClassOf(error: unknown): ErrorClass {
  if (error instanceof ConnectorError) return error.errorClass;
  return 'transient';
}
