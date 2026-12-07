import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RecordType, Source, UnifiedInput } from '../types/domain';

/**
 * Connector SDK.
 *
 * Every provider integration implements this contract. The synchronisation engine and the
 * orchestrator depend only on this interface, so a new provider is added by implementing the
 * interface and registering it — no changes to the engine are required.
 */

export type ErrorClass =
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'rate_limited'
  | 'invalid_checkpoint'
  | 'transient'
  | 'permanent';

export type CheckpointStrategy = 'page' | 'run';

export interface StreamDefinition {
  /** Stable machine name, unique per connector. Used as the checkpoint key. */
  name: string;
  label: string;
  recordType: RecordType;
  supportsIncremental: boolean;
  /**
   * `page`: a resumable checkpoint can be persisted after every page.
   * `run`: the provider token is only valid when the whole run completes, so the checkpoint is
   * committed once, after the last page. Pages are still persisted individually.
   */
  checkpointStrategy: CheckpointStrategy;
  primaryKey: string;
}

export type FieldType = 'string' | 'number' | 'boolean' | 'timestamp' | 'object';

export interface FieldDefinition {
  name: string;
  type: FieldType;
  nullable: boolean;
}

export interface StreamSchema {
  source: Source;
  stream: string;
  fields: FieldDefinition[];
  sampleSize: number;
  version: string;
}

/**
 * Durable provider checkpoint. Every field is optional; connectors set only what they need and the
 * engine stores the object verbatim as JSON.
 */
export const checkpointSchema = z
  .object({
    cursor: z.string().max(2048).nullable().optional(),
    syncToken: z.string().max(8192).nullable().optional(),
    /** Lower bound for the NEXT run. Advanced only when the corresponding window completed. */
    watermark: z.string().datetime({ offset: true }).nullable().optional(),
    /** Fixed window bounds of the run that owns `cursor`. Never advanced per page. */
    windowStart: z.string().datetime({ offset: true }).nullable().optional(),
    windowEnd: z.string().datetime({ offset: true }).nullable().optional(),
    pages: z.number().int().nonnegative().optional(),
  })
  .strict();

export type StreamCheckpoint = z.infer<typeof checkpointSchema>;

export interface ExtractRequest {
  stream: string;
  mode: 'full' | 'incremental';
  checkpoint: StreamCheckpoint | null;
  pageSize: number;
  /** Fixed for the whole run so the extraction window cannot drift. */
  now: Date;
  signal?: AbortSignal;
}

export interface ExtractedPage<TRaw = unknown> {
  records: TRaw[];
  /** Checkpoint that becomes durable together with `records`. */
  checkpoint: StreamCheckpoint | null;
  /** Source identities the provider explicitly reported as removed. */
  deletedIds?: string[];
  hasMore: boolean;
}

export interface Connector<TRaw = unknown> {
  readonly source: Source;
  readonly streams: readonly StreamDefinition[];
  /** Cheap credential/connectivity probe used by the UI and by `/streams`. */
  validateConnection(signal?: AbortSignal): Promise<{ ok: boolean; message: string }>;
  discoverSchema(stream: string, signal?: AbortSignal): Promise<StreamSchema>;
  extract(request: ExtractRequest): AsyncIterable<ExtractedPage<TRaw>>;
  normalize(record: TRaw, stream: string): UnifiedInput;
  classifyError(error: unknown): ErrorClass;
  /** Milliseconds the client should wait before the next request, from provider headers. */
  rateLimitDelayMs?(headers: Headers): number | null;
}

/** Stable, order-independent version hash for a discovered schema. */
export function schemaVersion(fields: FieldDefinition[]): string {
  const canonical = [...fields]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((field) => `${field.name}:${field.type}:${field.nullable ? 'null' : 'required'}`)
    .join('|');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}

export function inferFieldType(value: unknown): FieldType {
  if (value === null || value === undefined) return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (Array.isArray(value) || typeof value === 'object') return 'object';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) return 'timestamp';
  return 'string';
}

/**
 * Union of a declared field list and fields observed in a sample. A field is nullable when any
 * sample omits it or sets it to null. Unknown fields are reported, never dropped.
 */
export function discoverFields(declared: FieldDefinition[], samples: unknown[]): FieldDefinition[] {
  const byName = new Map<string, FieldDefinition>(declared.map((field) => [field.name, { ...field }]));
  for (const sample of samples) {
    if (!sample || typeof sample !== 'object') continue;
    for (const [name, value] of Object.entries(sample as Record<string, unknown>)) {
      const existing = byName.get(name);
      if (!existing) {
        byName.set(name, { name, type: inferFieldType(value), nullable: value === null || value === undefined });
        continue;
      }
      if (value === null || value === undefined) existing.nullable = true;
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function parseCheckpoint(value: unknown): StreamCheckpoint | null {
  if (value === null || value === undefined) return null;
  let payload: unknown = value;
  if (typeof value === 'string') {
    try {
      payload = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const parsed = checkpointSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

export function serializeCheckpoint(checkpoint: StreamCheckpoint | null | undefined): StreamCheckpoint | null {
  if (!checkpoint) return null;
  const parsed = checkpointSchema.safeParse(checkpoint);
  if (!parsed.success) throw new Error(`Invalid checkpoint: ${parsed.error.message}`);
  return parsed.data;
}

/** Schema differences between two versions, used by the schema-history endpoint. */
export function diffSchemas(previous: FieldDefinition[], next: FieldDefinition[]): Array<{ change: 'added' | 'removed' | 'type_changed' | 'nullability_changed'; field: string; from?: string; to?: string }> {
  const changes: Array<{ change: 'added' | 'removed' | 'type_changed' | 'nullability_changed'; field: string; from?: string; to?: string }> = [];
  const before = new Map(previous.map((field) => [field.name, field]));
  const after = new Map(next.map((field) => [field.name, field]));
  for (const [name, field] of after) {
    const prior = before.get(name);
    if (!prior) changes.push({ change: 'added', field: name, to: field.type });
    else if (prior.type !== field.type) changes.push({ change: 'type_changed', field: name, from: prior.type, to: field.type });
    else if (prior.nullable !== field.nullable) changes.push({ change: 'nullability_changed', field: name, from: String(prior.nullable), to: String(field.nullable) });
  }
  for (const name of before.keys()) if (!after.has(name)) changes.push({ change: 'removed', field: name, from: before.get(name)?.type });
  return changes;
}
