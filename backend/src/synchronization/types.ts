import type { StreamCheckpoint } from '../connectors/sdk';
import type { FieldDefinition } from '../connectors/sdk';
import type { Source, StreamState, SyncMode, UnifiedInput } from '../types/domain';

export interface PersistPageInput {
  runId: string;
  source: Source;
  stream: string;
  records: UnifiedInput[];
  /** Checkpoint committed in the SAME transaction as the records. */
  checkpoint: StreamCheckpoint | null;
  deletedIds: string[];
  schemaVersion: string | null;
}

export interface CompleteRunInput {
  runId: string;
  source: Source;
  stream: string;
  checkpoint: StreamCheckpoint | null;
  mode: SyncMode;
}

export interface SchemaRecordInput {
  source: Source;
  stream: string;
  fields: FieldDefinition[];
  version: string;
  sampleSize: number;
}

export interface ValidationErrorInput {
  source: Source;
  stream: string;
  sourceId: string;
  jobId: string;
  message: string;
}

/**
 * Persistence contract required by the engine. A production implementation is backed by MySQL;
 * tests use an in-memory fake, which keeps the engine's semantics testable without a database.
 */
export interface SyncStore {
  loadState(source: Source, stream: string): Promise<StreamState | null>;
  startLog(jobId: string, source: Source, stream: string, mode: SyncMode): Promise<number>;
  finishLog(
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
  ): Promise<void>;
  beginRun(input: { runId: string; source: Source; stream: string; mode: SyncMode }): Promise<void>;
  persistPage(input: PersistPageInput): Promise<{ inserted: number; updated: number; deleted: number }>;
  completeRun(input: CompleteRunInput): Promise<{ deleted: number }>;
  recordValidationErrors(input: ValidationErrorInput[]): Promise<void>;
  recordSchema(input: SchemaRecordInput): Promise<{ version: string; changed: boolean; changes: Array<Record<string, unknown>> }>;
}
