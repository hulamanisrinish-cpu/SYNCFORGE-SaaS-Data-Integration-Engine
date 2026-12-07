import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { getDatabase, closeDatabase } from '../backend/src/database/connection';
import { SyncRepository } from '../backend/src/database/repositories/sync.repository';
import type { UnifiedInput } from '../backend/src/types/domain';

/**
 * Reproducible ingestion benchmark.
 *
 * Scenario A ("baseline") is a faithful reproduction of the upstream write path: for every record,
 * a SELECT on the unified table, an unconditional provider upsert, then an INSERT or UPDATE — all
 * inside one transaction per page.
 * Scenario B ("optimized") calls the production SyncRepository.persistPage, which classifies a
 * whole batch with one SELECT per table and then writes with multi-row upserts.
 *
 * Both scenarios write the same rows, into the same MySQL instance, through the same driver.
 */

const SOURCE = 'github' as const;
const STREAM = 'issues';

function record(index: number): UnifiedInput {
  const updatedAt = new Date(Date.UTC(2026, 6, 1, 0, 0, 0, index)).toISOString();
  return {
    source: SOURCE,
    stream: STREAM,
    sourceId: `bench-${index}`,
    recordType: 'issue',
    name: 'octocat',
    email: null,
    title: `Benchmark issue ${index}`,
    amount: null,
    status: 'open',
    sourceUpdatedAt: new Date(updatedAt),
    rawData: {
      id: index,
      number: index,
      title: `Benchmark issue ${index}`,
      state: 'open',
      updated_at: updatedAt,
      body: 'x'.repeat(160),
      labels: [{ name: 'benchmark' }, { name: 'ingestion' }],
      user: { login: 'octocat', id: 1 },
    },
    isDeleted: false,
  };
}

const percentiles = (samples: number[]): { p50: number; p95: number; p99: number; mean: number } => {
  if (samples.length === 0) return { p50: 0, p95: 0, p99: 0, mean: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), mean: sorted.reduce((total, value) => total + value, 0) / sorted.length };
};

async function reset(db: ReturnType<typeof getDatabase>) {
  await db('unified_records').where({ source: SOURCE }).del();
  await db('github_records').del();
}

/** Upstream behaviour, reproduced query-for-query. */
async function writeBaseline(db: ReturnType<typeof getDatabase>, records: UnifiedInput[]): Promise<{ latencies: number[]; queries: number }> {
  let queries = 0;
  const onQuery = () => {
    queries += 1;
  };
  db.on('query', onQuery);
  const latencies: number[] = [];
  try {
    await db.transaction(async (trx) => {
      for (const item of records) {
        const started = performance.now();
        const existing = await trx('unified_records').select('source_updated_at').where({ source: item.source, source_id: item.sourceId }).first();
        if (existing && new Date(existing.source_updated_at).getTime() > item.sourceUpdatedAt.getTime()) continue;
        await trx('github_records')
          .insert({ source_id: item.sourceId, title: item.title, status: item.status, source_updated_at: item.sourceUpdatedAt, raw_data: JSON.stringify(item.rawData), created_at: new Date(), updated_at: new Date() })
          .onConflict('source_id')
          .merge({ title: item.title, status: item.status, source_updated_at: item.sourceUpdatedAt, raw_data: JSON.stringify(item.rawData), updated_at: new Date() });
        const values = {
          source: item.source,
          source_id: item.sourceId,
          stream: item.stream,
          record_type: item.recordType,
          name: item.name,
          email: item.email,
          title: item.title,
          amount: item.amount,
          status: item.status,
          source_updated_at: item.sourceUpdatedAt,
          raw_data: JSON.stringify(item.rawData),
          is_deleted: false,
          updated_at: new Date(),
        };
        if (existing) await trx('unified_records').where({ source: item.source, source_id: item.sourceId }).update(values);
        else await trx('unified_records').insert({ ...values, created_at: new Date() });
        latencies.push(performance.now() - started);
      }
    });
  } finally {
    db.removeListener('query', onQuery);
  }
  return { latencies, queries };
}

async function writeOptimized(db: ReturnType<typeof getDatabase>, records: UnifiedInput[]): Promise<{ latencies: number[]; queries: number }> {
  let queries = 0;
  const onQuery = () => {
    queries += 1;
  };
  db.on('query', onQuery);
  const latencies: number[] = [];
  const repository = new SyncRepository(db);
  try {
    const batchSize = 250;
    for (let index = 0; index < records.length; index += batchSize) {
      const batch = records.slice(index, index + batchSize);
      const started = performance.now();
      await repository.persistPage({ runId: 'benchmark', source: SOURCE, stream: STREAM, records: batch, checkpoint: null, deletedIds: [], schemaVersion: 'bench' });
      latencies.push(performance.now() - started);
    }
  } finally {
    db.removeListener('query', onQuery);
  }
  return { latencies, queries };
}

async function scenario(name: 'baseline' | 'optimized', count: number, db: ReturnType<typeof getDatabase>) {
  await reset(db);
  const records = Array.from({ length: count }, (_, index) => record(index + 1));
  const memoryBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  let peakRss = memoryBefore.rss;
  const sampler = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, 20);
  const started = performance.now();
  const result = name === 'baseline' ? await writeBaseline(db, records) : await writeOptimized(db, records);
  const durationMs = performance.now() - started;
  clearInterval(sampler);
  const cpu = process.cpuUsage(cpuBefore);
  const persisted = Number((await db('unified_records').where({ source: SOURCE }).count<{ total: string }[]>({ total: '*' }).first())?.total);
  const latency = percentiles(result.latencies);
  return {
    scenario: name,
    records: count,
    persisted,
    durationMs: Number(durationMs.toFixed(1)),
    throughputRecordsPerSecond: Number(((count / durationMs) * 1000).toFixed(1)),
    queries: result.queries,
    queriesPerRecord: Number((result.queries / count).toFixed(3)),
    latencyMs: {
      p50: Number(latency.p50.toFixed(3)),
      p95: Number(latency.p95.toFixed(3)),
      p99: Number(latency.p99.toFixed(3)),
      mean: Number(latency.mean.toFixed(3)),
      unit: name === 'baseline' ? 'per record (4 statements)' : 'per 250-record batch',
    },
    memory: {
      heapUsedBeforeMb: Number((memoryBefore.heapUsed / 1024 / 1024).toFixed(1)),
      peakRssMb: Number((peakRss / 1024 / 1024).toFixed(1)),
    },
    cpuMs: Number(((cpu.user + cpu.system) / 1000).toFixed(1)),
  };
}

async function main() {
  const counts = (process.argv.find((argument) => argument.startsWith('--records='))?.split('=')[1] ?? '1000')
    .split(',')
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0);
  const db = getDatabase();
  await db.raw('SELECT 1');
  const version = (await db.raw('SELECT VERSION() AS version'))[0]?.[0]?.version ?? 'unknown';
  const root = path.resolve(__dirname, '..');
  await mkdir(path.join(root, 'benchmarks/baseline'), { recursive: true });
  await mkdir(path.join(root, 'benchmarks/optimized'), { recursive: true });
  await mkdir(path.join(root, 'benchmarks/reports'), { recursive: true });

  const metadata = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    cpuCount: os.cpus().length,
    totalMemoryGb: Number((os.totalmem() / 1024 / 1024 / 1024).toFixed(1)),
    mysqlVersion: version,
    database: 'MySQL 8.4 in Docker Desktop',
    batchSize: 250,
    workload: 'deterministic synthetic GitHub-issue shaped rows (~400 bytes JSON payload each)',
    methodology: 'Same database, same driver, same rows. Baseline reproduces the upstream per-record write path; optimized calls the production persistPage. Query counts are measured from Knex query events. Latency percentiles are per-record for baseline and per-batch for optimized because the write units differ.',
  };

  const summary: Array<{ records: number; baseline: Awaited<ReturnType<typeof scenario>>; optimized: Awaited<ReturnType<typeof scenario>> }> = [];
  for (const count of counts) {
    const baseline = await scenario('baseline', count, db);
    const optimized = await scenario('optimized', count, db);
    summary.push({ records: count, baseline, optimized });
    await writeFile(path.join(root, `benchmarks/baseline/ingest-${count}.json`), JSON.stringify({ metadata, ...baseline }, null, 2));
    await writeFile(path.join(root, `benchmarks/optimized/ingest-${count}.json`), JSON.stringify({ metadata, ...optimized }, null, 2));
    console.log(JSON.stringify({ records: count, baseline: baseline.durationMs, optimized: optimized.durationMs, queries: [baseline.queries, optimized.queries] }));
  }

  const lines = [
    '# Benchmark results',
    '',
    `Generated: ${metadata.generatedAt}`,
    '',
    `Environment: Node ${metadata.node}, ${metadata.platform}, ${metadata.cpu} (${metadata.cpuCount} vCPU), ${metadata.totalMemoryGb} GB RAM, MySQL ${metadata.mysqlVersion} in Docker Desktop.`,
    '',
    'Method: same database, same driver, same generated rows. The baseline path reproduces the upstream per-record write sequence; the optimized path calls the production `SyncRepository.persistPage` (250-row batches). Query counts are measured from Knex query events.',
    '',
    '| Records | Baseline ms | Optimized ms | Baseline rec/s | Optimized rec/s | Baseline queries | Optimized queries | Speedup |',
    '|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...summary.map(({ records, baseline, optimized }) => `| ${records.toLocaleString()} | ${baseline.durationMs} | ${optimized.durationMs} | ${baseline.throughputRecordsPerSecond} | ${optimized.throughputRecordsPerSecond} | ${baseline.queries} | ${optimized.queries} | ${(baseline.durationMs / optimized.durationMs).toFixed(2)}x |`),
    '',
    'Latency percentiles are stored per dataset in `benchmarks/baseline/` and `benchmarks/optimized/`.',
    '',
    'These numbers are machine-specific. They measure ingestion only; provider HTTP latency is excluded and must be measured separately.',
    '',
  ];
  await writeFile(path.join(root, 'benchmarks/reports/SUMMARY.md'), lines.join('\n'));
  await closeDatabase();
}

void main().catch(async (error) => {
  console.error(error);
  await closeDatabase().catch(() => undefined);
  process.exit(1);
});
