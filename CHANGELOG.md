# Changelog

All notable changes to SYNCFORGE are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/).

## [2.0.0] — 2026-12-07

This release turns the upstream SyncFlow project into SYNCFORGE: a durable,
incremental synchronization engine. Findings referenced as `D#` come from
[`docs/INITIAL_AUDIT.md`](docs/INITIAL_AUDIT.md).

### Added

- **Connector SDK** (`backend/src/connectors/sdk.ts`): typed streams, schema discovery and
  versioning, per-stream checkpoint strategies (`page` and `run`), error classification
  (`transient`, `rate_limited`, `permission`, `invalid_checkpoint`, `permanent`), connection
  validation and a shared HTTP client with timeouts, bounded retries, `Retry-After` support and
  injectable transports for tests.
- **GitHub REST connector** (`github.connector.ts`): repository issues stream, `Link`-header
  cursor pagination that survives GitHub's 1,000-result page limit, incremental `since` windows,
  rate-limit awareness, pull-request filtering, normalisation and checkpointing.
- **Durable MySQL queue** (`backend/src/queue/`): `sync_jobs` table claimed with
  `FOR UPDATE SKIP LOCKED`, worker leases with expiry reclaim, exponential backoff, cancellation,
  retry, dedupe keys, per-source row locks (`sync_locks`), separate worker and scheduler entry
  points.
- **Stream-level state**: `stream_state` checkpoints, `sync_run_records` sighting sets,
  `stream_schemas` discovery history, `data_validation_errors`, `audit_log`.
- **Tombstone reconciliation**: records missing from a completed full sync are marked
  `is_deleted` with `deleted_at` instead of silently staying active (D6).
- **Bulk, stale-safe persistence**: one existence query per table per batch plus multi-row
  upserts, with staleness enforced on provider tables as well as `unified_records` (D7, D8).
- **API surface**: `/jobs`, `/jobs/:id`, `/jobs/:id/cancel`, `/jobs/:id/retry`, `/queue`,
  `/streams`, `/streams?validate=true`, `/schemas`, `/schema-changes`,
  `/schemas/:source/:stream/discover`, `/validation-errors`, `/audit-log`.
- **Observability**: structured redacted JSON logs, pipeline metrics (records, retries, queue
  depth, run duration, validation errors) and an audit trail.
- **SYNCFORGE console**: Overview, Connectors, Jobs & queue, Unified records, Execution logs and
  Demo controls pages with live queue depth, per-stream checkpoints and job actions.
- **Benchmark harness** (`benchmarks/run.ts`) with reproducible baseline and optimised scenarios,
  stored results and a generated summary.
- **Documentation**: rewritten README, `docs/architecture.md`, `docs/API.md`, `docs/DATABASE.md`,
  `docs/PERFORMANCE.md`, `docs/SECURITY.md`, Mermaid sources in `docs/diagrams/`, screenshots in
  `docs/screenshots/`.
- **Operations**: worker and scheduler Compose services, CI workflow, deployment checklist,
  MIT `LICENSE` and this changelog.

### Fixed

- **Watermark correctness (D1).** Incremental extraction now uses one clock reading per run,
  a fixed window, configurable overlap and safety lag; the watermark only advances after the final
  page commits. Full syncs anchor the watermark at run start.
- **Checkpoint durability (D2).** Each page's data and its checkpoint commit in the same
  transaction, so a restart resumes from the last committed cursor instead of replaying the run.
- **Refresh token leakage (D3).** The OAuth callback writes the token to a `0600` file inside
  `APP_SECRETS_DIR`; it is never logged or returned to the browser.
- **Demo key handling (D4).** Constant-time comparison, controls disabled by default, weak keys
  refused in production.
- **Testability of configuration (D5).** `createEnv(source)` and `testEnv()` build configuration
  explicitly instead of parsing ambient `process.env` at import time.
- **Failure-aware retries (D9).** 401/403/404 are not retried; 429 honours `Retry-After`; every
  request has a timeout and a cancellation signal.
- **MySQL type safety.** ISO-8601 provider timestamps are converted before DATETIME writes, and
  error text is truncated to fit TEXT columns, so a long provider message cannot abort a page.

### Changed

- `POST /sync` now enqueues a durable job (`202 { jobId, status, deduplicated }`) instead of
  returning `409 SYNC_ALREADY_RUNNING`.
- Webhooks enqueue jobs; they no longer run synchronization inside the request.
- The API process no longer schedules cron jobs; `npm run scheduler` owns scheduling and
  `npm run worker` owns execution.
- The frontend is rebranded SYNCFORGE with new navigation and typed API client.

### Removed

- Process-local "only one sync at a time" guard and the in-memory job registry.
- Global raw-body capture in favour of a webhook-scoped raw body parser.

### Known limitations

- No end-user authentication or multi-tenancy; `ADMIN_API_KEY` is optional and coarse.
- No OAuth token storage beyond environment variables (or the one-time hand-off file).
- Google watch-channel renewal is external to this repository.
- The mock payment source is intentionally a mock and is labelled as such in the UI.
