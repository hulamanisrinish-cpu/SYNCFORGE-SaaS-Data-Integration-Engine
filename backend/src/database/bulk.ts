import type { UnifiedInput } from '../types/domain';

/** Rows per multi-row statement. Keeps packets well below MySQL's default `max_allowed_packet`. */
export const BATCH_SIZE = 250;

export function chunk<T>(items: readonly T[], size = BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) batches.push(items.slice(index, index + size));
  return batches;
}

/**
 * A provider may return the same identity twice in a page (or across an overlapping window).
 * Keep the newest source timestamp so the batch is deterministic and stale copies cannot win.
 */
export function dedupeByIdentity(records: readonly UnifiedInput[]): UnifiedInput[] {
  const byId = new Map<string, UnifiedInput>();
  for (const record of records) {
    const current = byId.get(record.sourceId);
    if (!current || record.sourceUpdatedAt.getTime() >= current.sourceUpdatedAt.getTime()) byId.set(record.sourceId, record);
  }
  return [...byId.values()];
}

export function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') return new Date(value);
  return new Date(0);
}

export interface StalePartition {
  fresh: UnifiedInput[];
  /** Rows the destination already holds with a newer or equal timestamp. */
  stale: number;
}

/**
 * Removes records that would move a destination row backwards in time. Applied to BOTH the unified
 * table and every provider table, so the two can never diverge (upstream audit finding D7).
 */
export function partitionStale(records: readonly UnifiedInput[], existing: ReadonlyMap<string, Date>): StalePartition {
  const fresh: UnifiedInput[] = [];
  let stale = 0;
  for (const record of records) {
    const prior = existing.get(record.sourceId);
    if (prior && prior.getTime() > record.sourceUpdatedAt.getTime()) {
      stale += 1;
      continue;
    }
    fresh.push(record);
  }
  return { fresh, stale };
}
