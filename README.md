<div align="center">

# SYNCFORGE

**SaaS data integration and incremental synchronization engine**

[![License: MIT](https://img.shields.io/badge/license-MIT-0f766e.svg)](LICENSE)
[![Node.js 22](https://img.shields.io/badge/node-22-339933.svg)](https://nodejs.org)
[![MySQL 8.4](https://img.shields.io/badge/mysql-8.4-4479A1.svg)](https://dev.mysql.com/doc/relnotes/mysql/8.4/en/)
[![TypeScript](https://img.shields.io/badge/typescript-strict-3178C6.svg)](backend/tsconfig.json)

A durable, checkpointed pipeline that pulls HubSpot contacts, Google Calendar events, GitHub issues
and a mock payment feed into one normalised model — with per-page commits, resumable cursors,
tombstone reconciliation, a MySQL-backed job queue and an operations console.

</div>

---

## Screenshots

| Overview | Connectors |
|---|---|
| ![SYNCFORGE overview dashboard](docs/screenshots/dashboard.png) | ![Connector inventory with live health probes](docs/screenshots/connectors.png) |

| Jobs and queue | Unified records |
|---|---|
| ![Durable jobs with tries, leases and queue depth](docs/screenshots/jobs.png) | ![Normalised GitHub issues filtered by source](docs/screenshots/records.png) |

| Execution logs |
|---|
| ![Per-source execution logs with fallback flags](docs/screenshots/logs.png) |

![Architecture](docs/screenshots/architecture.png)

Screenshots were captured from the local stack with real connector output: 4,703 issues pulled from
`octocat/Hello-World` through the GitHub REST API, the 20-record mock payment feed, and jobs created
by the queue itself. They are not mock-ups.

Two states are shown honestly rather than hidden:

- The GitHub stream is **paused at GitHub's 60 requests/hour anonymous limit**, not failed — the page
  checkpoint is committed, so the next run resumes exactly where it stopped. A token raises the limit
  to 5,000/hour and the same run completes without intervention.
- HubSpot and Calendar show **not configured** because no provider credentials were supplied in this
  environment. Their connectors are implemented and unit-tested; they were not exercised against live
  accounts here.

## What it does

1. **Discovers** each connector's streams, schema versions and connection health.
2. **Extracts** provider pages inside a frozen time window with an explicit overlap and safety lag,
   so late-committing provider transactions are never skipped.
3. **Commits** each page's records **and** its checkpoint in one transaction; a crash resumes from
   the last committed cursor instead of replaying the run.
4. **Normalises** provider payloads into `(source, source_id)` identity, enforcing staleness so an
   out-of-order page cannot overwrite newer data.
5. **Reconciles** deletions at the end of a full sync by turning unseen records into tombstones.
6. **Runs everything through a durable queue** — `FOR UPDATE SKIP LOCKED`, worker leases, exponential
   backoff, cancellation, retry, dedupe and per-source row locks.
7. **Explains itself** through structured logs, pipeline metrics, an audit trail and a console.

## Implemented vs. not implemented

| Capability | State |
|---|---|
| HubSpot contacts full + incremental (search API watermark) | Implemented |
| Google Calendar full + incremental (`nextSyncToken`, OAuth 2.0) | Implemented |
| GitHub issues full + incremental (`since` + `Link` cursor) | Implemented |
| Mock payments with cursor semantics | Implemented (clearly labelled a mock source) |
| Per-page checkpointing, watermark correctness, tombstones | Implemented and tested |
| Durable queue: leases, backoff, dedupe, cancel, retry | Implemented and tested |
| Schema discovery, versioning, validation-error capture | Implemented |
| Audit log, metrics, request IDs, rate limits | Implemented |
| Multi-tenancy / end-user authentication | **Not implemented** — single deployment, optional `ADMIN_API_KEY` |
| Google watch-channel renewal | **Not implemented** — channels are provisioned externally |
| Provider OAuth token storage beyond env vars | **Not implemented** — one-time `0600` hand-off file |
| Automatic typed-column migration on schema change | **Not implemented** — versions are recorded, not applied |

The starting point was the public SyncFlow project. [`docs/INITIAL_AUDIT.md`](docs/INITIAL_AUDIT.md)
records 20 verified findings (D1–D20) from that codebase; [`CHANGELOG.md`](CHANGELOG.md) maps each fix
to this release.

## Quick start (Docker Compose)

```bash
cp .env.example .env      # set DB_PASSWORD, MYSQL_ROOT_PASSWORD, PAYMENTS_WEBHOOK_SECRET
docker compose up --build -d
docker compose ps
```

| Service | URL |
|---|---|
| Console | http://localhost:8080 |
| API | http://localhost:3000 |
| Swagger UI | http://localhost:3000/docs |
| MySQL | `localhost:3306` |

Topology: `mysql`, `backend` (API, no in-process worker), `worker` (claims jobs), `scheduler`
(cron → enqueue), `frontend` (Nginx). The backend runs migrations on start and `/ready` gates the
console.

Enqueue a job and watch it:

```bash
curl -X POST http://localhost:3000/sync -H 'content-type: application/json' -d '{"sources":["github","payments"]}'
curl 'http://localhost:3000/jobs?pageSize=5'
curl 'http://localhost:3000/queue'
```

## Local development

```bash
# MySQL 8.4 on 3307 (or point DB_* anywhere)
docker run -d --name syncforge-mysql \
  -e MYSQL_DATABASE=syncforge -e MYSQL_USER=syncforge -e MYSQL_PASSWORD=syncforge_local \
  -e MYSQL_ROOT_PASSWORD=syncforge_root_local -p 3307:3306 mysql:8.4

cp backend/.env.example backend/.env   # DB_PORT=3307, DEMO_CONTROLS_ENABLED=true for the lab
cd backend && npm ci && npm run migrate && npm run dev
# optional, full topology:
#   npm run dev:worker         npm run dev:scheduler

cd ../frontend && npm ci && npm run dev    # http://localhost:5173
```

The API binds `127.0.0.1:3000` by default; the frontend is built against `VITE_API_BASE_URL`
(`frontend/.env.example`). CORS allows exactly `FRONTEND_ORIGIN`.

## Connectors

| Source | Stream | Endpoint | Incremental | Checkpoint | Notes |
|---|---|---|---|---|---|
| HubSpot | contacts | CRM v3 objects + search | `lastmodifieddate > watermark` | page cursor | Expired `after` → one full fallback |
| Google Calendar | events | `events.list` via `googleapis` | `nextSyncToken` | run-level token | HTTP 410 → full fallback; tokens written to `0600` file |
| GitHub | issues | `GET /repos/{owner}/{repo}/issues` | `since` window | opaque `Link` cursor | Survives GitHub's 1,000-result page-number limit; pull requests filtered |
| Payments (mock) | payments | in-process service | numeric cursor | page cursor | Deterministic data; obvious mock, never billed as production |

Adding a provider means implementing the `Connector` interface in
[`backend/src/connectors/sdk.ts`](backend/src/connectors/sdk.ts) and registering it once in
[`registry.ts`](backend/src/connectors/registry.ts). The engine, queue, API and console stay unchanged.

## Synchronization semantics

**Frozen window.** One clock reading per run defines `[start − overlap, end − safety lag]`. The
watermark advances only when the final page commits. Defaults: 5-minute overlap, 60-second lag.

**Page-atomic checkpoints.** Records, provider rows, sighting rows and the checkpoint commit
together. Retries resume from the committed cursor; at-least-once delivery is safe because identity
is `(source, source_id)`.

**Staleness guard.** Incoming records older than the stored `source_updated_at` are ignored in both
the unified and provider tables.

**Tombstones.** A completed full sync compares its sighting set with the source and marks unseen
records `is_deleted` with `deleted_at`; incremental runs never reconcile.

**Failure classes.** `transient` retries with backoff, `rate_limited` honours reset/`Retry-After`,
`invalid_checkpoint` triggers one in-execution full backfill, `permission`/`permanent` fail fast.
A worker crash releases the job when its lease expires.

Details and diagrams: [`docs/architecture.md`](docs/architecture.md),
[`docs/diagrams/`](docs/diagrams/).

## Benchmarks

Measured on the development machine (Node 26, i5-8250U, MySQL 8.4 in Docker), same rows, same
driver, baseline reproducing the upstream per-record write path:

| Records | Baseline | Optimized | Queries (baseline → optimized) | Speedup |
|---:|---:|---:|---:|---:|
| 1,000 | 9,707.8 ms | 1,353.1 ms | 3,002 → 28 | **7.18×** |
| 10,000 | 49,000.2 ms | 23,037.0 ms | 30,002 → 280 | **2.13×** |

Reproduce with `cd backend && npm run benchmark -- --records=1000,10000`. Method, caveats and what was
*not* measured are in [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md).

## API

Full reference: [`docs/API.md`](docs/API.md) · OpenAPI: `GET /docs/openapi.json` · Swagger: `/docs`.

| Group | Endpoints |
|---|---|
| System | `/health`, `/ready`, `/metrics`, `/status`, `/streams[?validate=true]` |
| Jobs | `POST /sync`, `GET /jobs`, `GET /jobs/:id`, `POST /jobs/:id/cancel`, `POST /jobs/:id/retry`, `GET /queue` |
| Records | `GET /records`, `GET /records/:id`, `GET /logs` |
| Data quality | `GET /schemas`, `GET /schema-changes`, `POST /schemas/:source/:stream/discover`, `GET /validation-errors`, `GET /audit-log` |
| Webhooks | `POST /webhooks/{hubspot,calendar,payments}` — verified, then enqueued |
| Auth | `GET /auth/google`, `GET /auth/google/callback` |
| Demo | `POST /demo/:action` (guarded), `/mock/payments*` |

`POST /sync` returns `202 { jobId, status, deduplicated }`; jobs are deduplicated while an
equivalent source set is queued or running.

## Repository layout

```text
backend/
  src/connectors/      SDK, HTTP client, HubSpot, Calendar, GitHub, payments
  src/synchronization/ engine (windows, retries, fallback), run types, faults
  src/queue/           job repository, worker, scheduler, row locks
  src/database/        2 migrations, repositories, bulk writer
  src/schema/          record validation and schema digests
  src/observability/   structured logger, metrics, audit
  src/routes/          REST surface
  test/                60 unit tests, 9 database integration tests
frontend/              React 18 + Vite + Ant Design console
docs/                  audit, architecture, API, database, performance, security, diagrams, screenshots
benchmarks/            reproducible harness + stored results
scripts/               verify-stack.sh smoke test
```

## Testing and CI

```bash
cd backend
npm run typecheck
npm test            # 60 tests, no database required
npm run test:db     # 9 integration tests against MySQL
npm run build

cd ../frontend
npm run build
```

`.github/workflows/ci.yml` runs typecheck, unit tests, migrations, database tests and both builds on
every push and pull request, with a MySQL 8.4 service container.

## Configuration

Backend variables are validated by Zod at startup (`backend/src/config/env.ts`); an invalid or unsafe
production configuration refuses to boot. The complete list lives in
[`backend/.env.example`](backend/.env.example) and [`docs/API.md`](docs/API.md). The ones that matter
most:

| Variable | Purpose |
|---|---|
| `DB_*`, `DB_POOL_*` | MySQL connection and pool |
| `SYNC_PAGE_SIZE`, `SYNC_OVERLAP_MS`, `SYNC_SAFETY_LAG_MS` | Window and page policy |
| `SYNC_MAX_ATTEMPTS`, `SYNC_RETRY_DELAYS_MS`, `SYNC_JOB_TIMEOUT_MS` | Retry policy |
| `SYNC_WORKER_ENABLED`, `SYNC_WORKER_POLL_MS`, `SYNC_LEASE_MS` | Worker placement and leases |
| `SYNC_CRON`, `SYNC_TIMEZONE` | Scheduler |
| `GITHUB_REPOSITORY`, `GITHUB_TOKEN` | GitHub connector (token optional; 60 req/h anonymous) |
| `HUBSPOT_ACCESS_TOKEN`, `HUBSPOT_WEBHOOK_CLIENT_SECRET` | HubSpot |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_CALENDAR_ID` | Calendar |
| `ADMIN_API_KEY` | Optional coarse API gate |
| `DEMO_CONTROLS_ENABLED`, `DEMO_CONTROL_KEY` | Fault-injection lab |

## Security

Helmet, CORS allowlist, request IDs, per-route rate limits, constant-time secret comparison, HMAC
webhook verification, a production startup guard and an audit log. Refresh tokens are written to a
`0600` file and never logged. **There is no end-user authentication or multi-tenancy**; do not expose
the API publicly without an auth proxy. See [`docs/SECURITY.md`](docs/SECURITY.md).

## Limitations

- Single-tenant by design; `ADMIN_API_KEY` is coarse and optional.
- No provider credential vault or rotation; tokens live in environment variables.
- Google watch channels are provisioned outside this repository.
- Rate limiting and fault injection are process-local.
- Schema changes are detected and versioned, not auto-migrated into typed columns.
- The payment source is a mock and is labelled as such everywhere it appears.
- `sync_run_records`, `sync_logs`, `validation_errors` and `audit_log` grow without retention; add a
  pruning job before production.

## License and attribution

MIT © 2026 **Srinish Hulamani** ([@hulamanisrinish-cpu](https://github.com/hulamanisrinish-cpu)) —
see [`LICENSE`](LICENSE).

Inherited from the public SyncFlow project by [@swtsanjay](https://github.com/swtsanjay/syncflow)
(Express API, MySQL schema, HubSpot/Calendar connectors, React console, Docker/Nginx). The upstream
snapshot had no licence file; provenance and every change are recorded in
[`docs/INITIAL_AUDIT.md`](docs/INITIAL_AUDIT.md) and [`CHANGELOG.md`](CHANGELOG.md).
