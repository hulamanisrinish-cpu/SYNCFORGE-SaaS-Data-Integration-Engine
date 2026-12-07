# Performance

## Measurement method

`benchmarks/run.ts` writes the same deterministic GitHub-issue-shaped rows twice into the same MySQL
8.4 instance through the same Knex/mysql2 driver:

- **baseline** reproduces the upstream write path exactly: per record one existence `SELECT`, one
  provider upsert, one `INSERT`/`UPDATE` — four statements per record, all inside one transaction.
- **optimized** calls the production `SyncRepository.persistPage` with 250-row batches.

Query counts come from Knex `query` events. Latency percentiles are per record for the baseline and
per 250-record batch for the optimized path, because the unit of work differs. Run it yourself:

```bash
cd backend
npm run benchmark -- --records=1000,10000   # needs a migrated MySQL
```

Raw results: `benchmarks/baseline/*.json`, `benchmarks/optimized/*.json`.
Generated summary: [`benchmarks/reports/SUMMARY.md`](../benchmarks/reports/SUMMARY.md).

## Measured results

Machine: Node v26.13.0, Windows 10 (x64), Intel Core i5-8250U (8 vCPU), 7.9 GB RAM, MySQL 8.4.13 in
Docker Desktop. Measured on 2026-12-07.

| Records | Baseline | Optimized | Baseline rec/s | Optimized rec/s | Baseline queries | Optimized queries | Speedup |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 9,707.8 ms | 1,353.1 ms | 103.0 | 739.0 | 3,002 | 28 | **7.18×** |
| 10,000 | 49,000.2 ms | 23,037.0 ms | 204.1 | 434.1 | 30,002 | 280 | **2.13×** |

The 10k case is dominated by MySQL index maintenance on a laptop-class CPU and is the honest number to
quote for large backfills. The 1k case shows the fixed per-statement overhead that bulk writes remove.

## Why the query count matters

The optimized path issues ~5 statements per page instead of 4 per record. At 10,000 records that is 280
statements instead of 30,002 — a 107× reduction in round trips — which bounds transaction duration and
row-lock hold time even when wall-clock throughput is limited by the database itself.

## What was not measured

- Provider HTTP latency and rate-limit backoff (HubSpot, Google, GitHub). These dominate real
  incremental runs and depend on the account, token and network.
- End-to-end job throughput with multiple workers. The queue is designed for it (`SKIP LOCKED`), but
  the benchmark intentionally isolates persistence.
- Memory under sustained 100k+ record backfills. Peak RSS stayed near 105 MB at 10k records.

## Correctness guardrails retained

Bulk writing does not relax the invariants: staleness is still enforced on both tables, checkpoints
still commit with their page, and tombstones still reconcile at the end of a full sync. The database
integration tests in `backend/test/integration/database.itest.ts` assert each of these.
