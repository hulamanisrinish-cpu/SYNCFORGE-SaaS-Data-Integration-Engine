export type Labels = Record<string, string | number>;
type Sample = { labels: Labels; value: number };

const labelKey = (labels: Labels): string =>
  Object.keys(labels)
    .sort()
    .map((key) => `${key}="${String(labels[key]).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`)
    .join(',');

abstract class Metric {
  protected readonly samples = new Map<string, Sample>();
  constructor(public readonly name: string, public readonly help: string, public readonly type: 'counter' | 'gauge' | 'histogram') {}
  abstract render(): string[];
  protected format(labels: Labels, value: number, suffix = ''): string {
    const key = labelKey(labels);
    return `${this.name}${suffix}${key ? `{${key}}` : ''} ${Number.isFinite(value) ? value : 0}`;
  }
}

export class Counter extends Metric {
  constructor(name: string, help: string) {
    super(name, help, 'counter');
  }
  inc(labels: Labels = {}, by = 1): void {
    const key = labelKey(labels);
    const current = this.samples.get(key);
    this.samples.set(key, { labels, value: (current?.value ?? 0) + by });
  }
  render(): string[] {
    return [...this.samples.values()].map((sample) => this.format(sample.labels, sample.value));
  }
}

export class Gauge extends Metric {
  constructor(name: string, help: string) {
    super(name, help, 'gauge');
  }
  set(labels: Labels, value: number): void {
    this.samples.set(labelKey(labels), { labels, value });
  }
  render(): string[] {
    return [...this.samples.values()].map((sample) => this.format(sample.labels, sample.value));
  }
}

export class Histogram extends Metric {
  private readonly totals = new Map<string, { labels: Labels; sum: number; count: number }>();
  constructor(name: string, help: string) {
    super(name, help, 'histogram');
  }
  observe(labels: Labels, value: number): void {
    const key = labelKey(labels);
    const current = this.totals.get(key) ?? { labels, sum: 0, count: 0 };
    current.sum += value;
    current.count += 1;
    this.totals.set(key, current);
  }
  render(): string[] {
    return [...this.totals.values()].flatMap((sample) => [this.format(sample.labels, sample.sum, '_sum'), this.format(sample.labels, sample.count, '_count')]);
  }
}

export const httpRequests = new Counter('syncforge_http_requests_total', 'HTTP requests by method, route and status.');
export const httpDuration = new Histogram('syncforge_http_request_duration_ms', 'HTTP request duration in milliseconds.');
export const recordsFetched = new Counter('syncforge_records_fetched_total', 'Records fetched from providers.');
export const recordsInserted = new Counter('syncforge_records_inserted_total', 'Records inserted into the destination.');
export const recordsUpdated = new Counter('syncforge_records_updated_total', 'Records updated in the destination.');
export const recordsDeleted = new Counter('syncforge_records_deleted_total', 'Records tombstoned after reconciliation.');
export const recordsRejected = new Counter('syncforge_records_rejected_total', 'Records rejected by validation.');
export const syncRetries = new Counter('syncforge_sync_retries_total', 'Retries performed by the synchronization engine.');
export const rateLimitEvents = new Counter('syncforge_rate_limit_events_total', 'Provider rate-limit responses and proactive throttles.');
export const connectorErrors = new Counter('syncforge_connector_errors_total', 'Classified connector errors.');
export const expiredCheckpoints = new Counter('syncforge_expired_checkpoints_total', 'Expired or invalid provider checkpoints.');
export const syncDuration = new Histogram('syncforge_sync_duration_ms', 'Per-source synchronization duration in milliseconds.');
export const syncPages = new Counter('syncforge_sync_pages_total', 'Pages persisted per source.');
export const jobEvents = new Counter('syncforge_jobs_total', 'Durable jobs by terminal state.');
export const queueDepth = new Gauge('syncforge_queue_depth', 'Durable jobs waiting by status.');
export const activeWorkers = new Gauge('syncforge_active_workers', 'Worker leases currently held.');

const ALL = [
  httpRequests,
  httpDuration,
  recordsFetched,
  recordsInserted,
  recordsUpdated,
  recordsDeleted,
  recordsRejected,
  syncRetries,
  rateLimitEvents,
  connectorErrors,
  expiredCheckpoints,
  syncDuration,
  syncPages,
  jobEvents,
  queueDepth,
  activeWorkers,
];

export function renderMetrics(): string {
  const lines: string[] = [];
  for (const metric of ALL) {
    lines.push(`# HELP ${metric.name} ${metric.help}`, `# TYPE ${metric.name} ${metric.type}`);
    lines.push(...metric.render());
  }
  return `${lines.join('\n')}\n`;
}

export function resetMetricsForTests(): void {
  for (const metric of ALL) {
    (metric as unknown as { samples: Map<string, unknown> }).samples.clear();
    const totals = (metric as unknown as { totals?: Map<string, unknown> }).totals;
    totals?.clear();
  }
}
