import type { ConnectorCatalog, Page, QueueInfo, SchemaVersion, Source, SourceStatus, SyncJob, SyncLog, UnifiedRecord } from '../types';

const base = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '') ?? 'http://localhost:3000';
const apiKey = (import.meta.env.VITE_API_KEY as string | undefined) ?? '';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}), ...init?.headers },
  });
  const body = response.status === 204 ? undefined : await response.json().catch(() => undefined);
  if (!response.ok) throw new Error((body as { error?: { message?: string } } | undefined)?.error?.message ?? `Request failed (${response.status})`);
  return body as T;
}

const query = (values: Record<string, string | number | boolean | undefined>) => {
  const params = new URLSearchParams();
  Object.entries(values).forEach(([key, value]) => value !== undefined && params.set(key, String(value)));
  return params.toString();
};

export const api = {
  status: () => request<{ data: SourceStatus[] }>('/status'),
  records: (values: Record<string, string | number | boolean | undefined>) => request<Page<UnifiedRecord>>(`/records?${query(values)}`),
  logs: (values: Record<string, string | number | undefined>) => request<Page<SyncLog>>(`/logs?${query(values)}`),
  sync: (sources?: Source[]) => request<{ jobId: string; status: string; deduplicated: boolean }>('/sync', { method: 'POST', body: JSON.stringify(sources ? { sources } : {}) }),
  jobs: (values: Record<string, string | number | undefined>) => request<Page<SyncJob>>(`/jobs?${query(values)}`),
  job: (id: string) => request<{ data: SyncJob & { logs: SyncLog[] } }>(`/jobs/${id}`),
  retryJob: (id: string) => request<{ data: SyncJob }>(`/jobs/${id}/retry`, { method: 'POST' }),
  cancelJob: (id: string) => request<{ data: { applied: string } }>(`/jobs/${id}/cancel`, { method: 'POST' }),
  queue: () => request<{ data: QueueInfo }>('/queue'),
  connectors: (validate = false) => request<{ data: ConnectorCatalog[] }>(`/streams${validate ? '?validate=true' : ''}`),
  schemas: () => request<{ data: SchemaVersion[] }>('/schemas'),
  discoverSchema: (source: Source, stream: string) => request<{ data: { version: string; changed: boolean; fields: SchemaVersion['fields'] } }>(`/schemas/${source}/${stream}/discover`, { method: 'POST' }),
  validationErrors: (values: Record<string, string | number | undefined>) => request<Page<{ id: number; source: Source; stream: string; sourceId: string | null; jobId: string | null; message: string; createdAt: string }>>(`/validation-errors?${query(values)}`),
  demo: (action: string, key: string) => request<{ message?: string }>(`/demo/${action}`, { method: 'POST', headers: { 'X-Demo-Key': key } }),
};
