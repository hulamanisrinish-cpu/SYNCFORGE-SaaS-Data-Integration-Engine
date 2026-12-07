export type Source = 'hubspot' | 'calendar' | 'payments' | 'github';

export interface StreamStatus {
  stream: string;
  status: string;
  lastSyncAt: string | null;
  cursor: string | null;
  syncToken: string | null;
  watermark: string | null;
  checkpoint: Record<string, unknown> | null;
}

export interface SourceStatus {
  source: Source;
  status: 'never_synced' | 'running' | 'success' | 'failed';
  lastSyncAt: string | null;
  records: number;
  failures: number;
  retryCount: number;
  cursor: string | null;
  syncToken: string | null;
  watermark: string | null;
  error?: string | null;
  streams: StreamStatus[];
}

export interface UnifiedRecord {
  id: number;
  source: Source;
  stream: string;
  sourceId: string;
  recordType: string;
  name: string | null;
  email: string | null;
  title: string | null;
  amount: string | null;
  status: string | null;
  sourceUpdatedAt: string;
  schemaVersion: string | null;
  isDeleted: boolean;
  deletedAt: string | null;
  rawData: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SyncLog {
  id: number;
  jobId: string;
  source: Source;
  stream: string;
  mode: 'full' | 'incremental';
  startedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  recordsFetched: number;
  recordsInserted: number;
  recordsUpdated: number;
  recordsDeleted: number;
  retryCount: number;
  fallbackTriggered: boolean;
  status: 'running' | 'success' | 'failed';
  error: string | null;
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface SyncJob {
  id: string;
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
  cancelRequested: boolean;
  requestedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StreamDefinition {
  name: string;
  label: string;
  recordType: string;
  supportsIncremental: boolean;
  checkpointStrategy: 'page' | 'run';
}

export interface ConnectorCatalog {
  source: Source;
  streams: StreamDefinition[];
  health?: { ok: boolean; message: string };
}

export interface SchemaVersion {
  source: Source;
  stream: string;
  version: string;
  fields: Array<{ name: string; type: string; nullable: boolean }>;
  sampleSize: number;
  discoveredAt: string;
}

export interface QueueInfo {
  depth: Record<string, number>;
  locks: Array<{ source: string; lockedBy: string; expiresAt: string }>;
}

export interface Page<T> {
  data: T[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
}
