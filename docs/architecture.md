# Architecture

SYNCFORGE is an incremental synchronization engine: a set of provider connectors feed a durable,
checkpointed pipeline that normalises records into one model, stores both provider and unified rows,
and exposes the whole system through an operations API and console.

## Process topology

```text
                 ┌──────────────┐        ┌──────────────┐        ┌──────────────┐
  HTTP clients → │  API process │        │ Worker       │        │ Scheduler    │
  Console        │  Express     │        │ SKIP LOCKED  │        │ cron tick    │
  Webhooks       │  enqueue     │        │ leases       │        │ dedupe enqueue│
                 └──────┬───────┘        └──────┬───────┘        └──────┬───────┘
                        │                       │                       │
                        └───────────────┬───────┴───────────────────────┘
                                        ▼
                                   MySQL 8.4
                sync_jobs · sync_locks · stream_state · sync_run_records
                unified_records · provider tables · stream_schemas
                data_validation_errors · audit_log · sync_logs
```

The API never runs a synchronization inline. `POST /sync`, webhooks and the cron scheduler only
enqueue a durable `sync_jobs` row; the worker claims it. A local deployment may run the worker
inside the API process (`SYNC_WORKER_ENABLED=true`, the default), while a scaled deployment runs
`npm run worker` and `npm run scheduler` as separate services.

## A synchronization run

```text
claim job (FOR UPDATE SKIP LOCKED)
  └─ acquire per-source row lock (sync_locks, lease)
      └─ per source, concurrently bounded:
          read stream_state checkpoint  → full | incremental
          connector.extract(): frozen window, resumable cursor
            └─ page → normalize → validate → persistPage [one transaction]
                 ├─ multi-row upsert (provider + unified), staleness enforced
                 ├─ sighting rows (sync_run_records)
                 └─ checkpoint update
          final page → advance watermark
          full sync → reconcile tombstones, record schema version
      └─ release source lock, write sync_logs, complete job
```

Failure handling:

| Class | Reaction |
|---|---|
| `transient` | Retry with exponential backoff and jitter, resuming from the committed cursor |
| `rate_limited` | Wait for `Retry-After`/reset, then retry |
| `invalid_checkpoint` | Clear the stream checkpoint and run one full sync in the same execution |
| `permission` / `permanent` | Fail the source without retrying |

If the worker dies, the lease expires and another worker reclaims the job; the checkpoint makes the
reclaim cheap.

## Connector contract

`backend/src/connectors/sdk.ts` defines what a connector may and may not do:

- declares `streams` (name, record type, incremental support, checkpoint strategy);
- `extract(request)` yields `{ records, checkpoint, hasMore }` and must not perform writes;
- `normalize(record, stream)` is pure and returns the unified shape plus soft-delete intent;
- `classifyError(error)` maps provider failures to the retry classes above;
- `validateConnection()` and `discoverSchema()` are side-effect free probes;
- HTTP goes through the injected `HttpClient` (timeout, retries, `Retry-After`, test doubles).

Providers implemented today:

| Source | Stream | Incremental mechanism | Checkpoint |
|---|---|---|---|
| HubSpot | contacts | `lastmodifieddate > watermark` search | page cursor |
| Google Calendar | events | `nextSyncToken` | run-level sync token |
| GitHub | issues | `since` window + `Link` cursor | opaque cursor |
| Payments (mock) | payments | numeric cursor | page cursor |

## Data model

`unified_records` is keyed by `(source, source_id)` and carries `stream`, `record_type`, normalised
fields, `source_updated_at`, `schema_version`, `raw_data` and soft deletion. Provider tables mirror
the payload; `stream_state` holds checkpoints; `sync_run_records` holds a full sync's sighting set for
tombstones; `stream_schemas` versions discovered fields. See [`DATABASE.md`](DATABASE.md).

## Design decisions worth knowing

- **MySQL as the queue.** No Redis dependency: `FOR UPDATE SKIP LOCKED` plus leases gives at-least-once
  delivery with a single datastore, and job state is observable with SQL.
- **Row locks instead of `GET_LOCK`.** Advisory locks are connection-scoped; a pooled connection
  returning to the pool would drop the lock mid-run. `sync_locks` has an explicit lease.
- **Fixed extraction window.** One clock reading per run, an overlap and a safety lag prevent the
  "moving watermark" bug that silently skips records (audit finding D1).
- **Checkpoint with data.** One transaction per page makes retries resume rather than replay (D2).
- **Same identity everywhere.** Provider and unified rows share `(source, source_id)`, so retries,
  duplicate webhooks and overlapping windows are idempotent.

## Known architectural limits

- No multi-tenancy: one dataset per deployment.
- No authentication on read APIs; `ADMIN_API_KEY` is optional and coarse.
- Google watch channels are provisioned externally; the API only receives notifications.
- Rate limiting and fault injection are process-local.
- Schema *evolution* is detected and versioned, but not used to migrate typed columns automatically.
