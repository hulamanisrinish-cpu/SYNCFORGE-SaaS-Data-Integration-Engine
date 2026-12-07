# Database and data model

MySQL 8.4, InnoDB, `utf8mb4`, `DATETIME(3)` and native `JSON`. All timestamps are UTC. Migrations run
with `npm run migrate` (Knex) and are additive on top of the original SyncFlow schema.

## Tables

### Provider tables

| Table | Identity | Purpose |
|---|---|---|
| `hubspot_records` | `source_id` unique | Contacts with email, name, provider timestamps, raw JSON |
| `calendar_records` | `source_id` unique | Events with calendar, title, status, start/end, raw JSON |
| `payment_records` | `source_id` unique | Mock payments with `DECIMAL(15,2)` amounts |
| `github_records` | `source_id` unique | Issues with number, author, state, URL, `closed_at`, raw JSON |

Provider tables mirror the source payload for auditability. They are written in the same transaction
as `unified_records` and apply the same staleness rule: a row whose `source_updated_at` is older than
the stored value is ignored, so an out-of-order page cannot regress provider state.

### Unified model

`unified_records` holds one row per `(source, source_id)` with `stream`, `record_type`, `name`,
`email`, `title`, `amount`, `status`, `source_updated_at`, `schema_version`, `raw_data` and soft
deletion (`is_deleted`, `deleted_at`). Indexes cover `(source, is_deleted)`, `(stream, source_updated_at)`,
status and email.

### Synchronization state

| Table | Purpose |
|---|---|
| `stream_state` | One row per `(source, stream)` with `cursor`, `sync_token`, `watermark`, the full `checkpoint` JSON, last status/error |
| `sync_state` | Legacy per-source summary kept in sync for backwards compatibility and the dashboard |
| `sync_run_records` | Primary key `(run_id, source_id)` — the sighting set used for tombstone reconciliation |
| `sync_jobs` | Durable job queue: status, attempts, `run_after`, `locked_by`, `lease_expires_at`, `cancel_requested`, result |
| `sync_locks` | Per-source row lock with owner and expiry (not `GET_LOCK`: advisory locks are connection-scoped and die when Knex returns the connection to the pool) |
| `stream_schemas` | Discovered field sets, versioned by normalized field digest |
| `data_validation_errors` | Records that failed normalisation, with job and source identity |
| `audit_log` | Actor, action, target, metadata for enqueue, cancel, retry, schema discovery and demo actions |
| `sync_logs` | Per-source execution log: mode, counters, retries, fallback, duration, error |

## Checkpoints

Checkpoint strategy is a property of the stream, not the connector:

- `page` (HubSpot contacts, GitHub issues, mock payments): `{ cursor, watermark, windowStart, windowEnd, pages }`.
  `cursor` is provider-opaque — a GitHub `Link` cursor, a HubSpot `after`, a numeric payment cursor.
- `run` (Google Calendar): `{ syncToken, watermark }`. Google provides no intermediate cursor, so the
  checkpoint is written only when the run completes.

Checkpoint and page data share one transaction (`SyncRepository.persistPage`). A process crash after
commit resumes from the committed cursor; a crash before commit replays the page, which is safe
because identity is `(source, source_id)`.

## Deletion (tombstones)

A completed full sync reconciles the run's sighting set against the source: rows not seen are marked
`is_deleted = 1`, `deleted_at = now()` in both the unified and provider tables, and the tombstone count
is recorded in `sync_logs.records_deleted`. Incremental syncs never reconcile, because they only see
a window.

## Transaction shape

`persistPage` runs one transaction per page and issues a fixed number of statements:

1. one existence query for the unified batch and one for the provider batch;
2. one multi-row upsert per table (250-row chunks);
3. one insert into `sync_run_records` for the sighting set;
4. the `stream_state` checkpoint update.

That is ~5 statements per page instead of ~4 per record in the upstream implementation. Measured
throughput and query counts are in [`PERFORMANCE.md`](PERFORMANCE.md).

## Retention and growth

`sync_run_records` is the largest table (one row per record per full sync). It is pruned by run id
when the run completes and can be partitioned by `created_at` in a larger deployment. `sync_logs`,
`data_validation_errors` and `audit_log` are append-only; add a retention job before production use.

## Migrating an existing SyncFlow database

The migration `202607120002_syncforge_engine` is additive: it backfills `stream` values from the
legacy source mapping, copies `sync_state` into `stream_state`, and seeds the GitHub source. It does
not drop or rewrite existing records. Roll back with `npm run migrate:rollback`.
