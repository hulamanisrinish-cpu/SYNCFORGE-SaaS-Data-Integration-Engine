# Benchmark results

Generated: 2026-12-07T17:21:10.063Z

Environment: Node v26.13.0, win32 10.0.19045 (x64), Intel(R) Core(TM) i5-8250U CPU @ 1.60GHz (8 vCPU), 7.9 GB RAM, MySQL 8.4.13 in Docker Desktop.

Method: same database, same driver, same generated rows. The baseline path reproduces the upstream per-record write sequence; the optimized path calls the production `SyncRepository.persistPage` (250-row batches). Query counts are measured from Knex query events.

| Records | Baseline ms | Optimized ms | Baseline rec/s | Optimized rec/s | Baseline queries | Optimized queries | Speedup |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 10,000 | 49000.2 | 23037 | 204.1 | 434.1 | 30002 | 280 | 2.13x |

Latency percentiles are stored per dataset in `benchmarks/baseline/` and `benchmarks/optimized/`.

These numbers are machine-specific. They measure ingestion only; provider HTTP latency is excluded and must be measured separately.
