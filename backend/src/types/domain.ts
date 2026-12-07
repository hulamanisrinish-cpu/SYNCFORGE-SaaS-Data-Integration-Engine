export const sources = ['hubspot', 'calendar', 'payments', 'github'] as const;
export type Source = (typeof sources)[number];

export type RecordType = 'contact' | 'event' | 'payment' | 'issue';
export const recordTypes: readonly RecordType[] = ['contact', 'event', 'payment', 'issue'];

export type SyncMode = 'full' | 'incremental';

/**
 * Deterministic demonstration source.
 *
 * Payments are generated in-process and are NOT a real payment-provider integration.
 * They exist so the pipeline can be exercised end-to-end without third-party credentials.
 */
export interface Payment {
  id: string;
  customerName: string;
  email: string;
  amount: string;
  currency: string;
  status: 'succeeded' | 'pending' | 'failed' | 'refunded';
  updatedAt: string;
  cursor: number;
}

export interface RecordQuery {
  page: number;
  pageSize: number;
  search?: string;
  source?: Source;
  recordType?: string;
  status?: string;
  sortBy: 'sourceUpdatedAt' | 'createdAt' | 'name' | 'amount' | 'status';
  sortOrder: 'asc' | 'desc';
  includeDeleted: boolean;
}

export interface LogQuery {
  page: number;
  pageSize: number;
  source?: Source;
  status?: string;
  jobId?: string;
}

/** Normalised destination shape shared by every connector. */
export interface UnifiedInput {
  source: Source;
  stream: string;
  sourceId: string;
  recordType: RecordType;
  name: string | null;
  email: string | null;
  title: string | null;
  amount: string | null;
  status: string | null;
  sourceUpdatedAt: Date;
  rawData: unknown;
  isDeleted: boolean;
}

export interface StreamState {
  cursor: string | null;
  syncToken: string | null;
  watermark: Date | null;
  checkpoint: unknown;
  lastSyncAt: Date | null;
  lastStatus: string;
  lastError: string | null;
}
