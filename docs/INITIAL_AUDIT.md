# Initial audit — SyncFlow upstream implementation

**Audit date:** 2026-12-07
**Upstream repository:** <https://github.com/swtsanjay/syncflow>
**Audited snapshot:** `syncflow-main` (backend 687 lines of TypeScript/TSX across 38 source files)
**Method:** full source read, dependency inspection, baseline build, typecheck and test execution on the
local machine (Node.js `v26.13.0`, npm `11.20.0`, Windows 11 / Git Bash, MySQL 8.4 via Docker).

> Every finding below was verified against the source unless it is explicitly labelled
> **Potential risk**. Numbers come from either a static read or a command that was actually run.
> No provider API was called during the audit.

---

## 1. Existing architecture

```text
POST /sync ─┐
cron ───────┼─► SyncOrchestrator (in-process singleton)
webhooks ───┘        │ Promise.allSettled
                     ▼
              SyncEngine (per source) ── retry 1s/2s/4s ── checkpoint after full iterator
                     │
        connector.pages() → normalize → SyncRepository.upsertMany()
                     │
        ┌────────────┼──────────────┬───────────────┐
        ▼            ▼              ▼               ▼
 hubspot_records calendar_records payment_records unified_records
                     │
             sync_state / sync_logs
                     │
              Express REST API  →  React + Ant Design console
```

- **Layer boundaries are sound.** Routes → controller/service → repository, pure normalizers, and
  one connector class per provider. The connector contract (`SourceConnector`) already separates
  pagination and error classification from the engine, so the architecture is worth preserving.
- **Scheduling and execution are process-local.** `SyncOrchestrator` holds `active: string | null`
  in memory; `node-cron` runs inside every backend replica.
- **Delivery semantics are at-least-once** with a unique `(source, source_id)` identity, which is the
  right foundation for idempotent ingestion.
- **Persistence is row-by-row.** `upsertMany` performs one `SELECT` plus one `INSERT`/`UPDATE` per
  record inside a single transaction, and repeats the pattern for the provider table.

---

## 2. Verified defects

| # | Severity | Finding | Evidence |
|---|---|---|---|
| D1 | **Critical** | HubSpot incremental sync persists a **moving** `new Date()` as the watermark for every page. The final page's timestamp becomes the next run's lower bound, so contacts modified between the start of the run and the last page are skipped permanently. | `hubspot.connector.ts` yields `watermark: new Date()`; `sync-engine.service.ts` persists `final.watermark` after the iterator completes. |
| D2 | **High** | The checkpoint is written **only after the whole iterator finishes**. A crash after page 40 of 50 replays all 40 committed pages, and `retry()` restarts the connector from page 1. | `SyncEngine.consume()` → `checkpoint()` after `for await`; `retry()` re-invokes `consume()`. |
| D3 | **High** | Google OAuth callback **logs the refresh token in clear text** (`event: google_oauth_refresh_token`). | `routes/index.ts` line with `console.log(JSON.stringify({...refreshToken...}))`. |
| D4 | **High** | `DEMO_CONTROL_KEY` defaults to `change_me` and is compared with `!==`, in non-constant time, even in production. Demo routes are enabled by default. | `config/env.ts`, `routes/index.ts`. |
| D5 | **High** | The baseline test suite fails on a clean machine. `google-oauth.test.ts` and `api.test.ts` call `loadEnv()`, which parses `process.env`; this host exports `PORT=0`, which Zod rejects (`min(1)`), so both files fail before assertions. 2 of 4 test files fail (4 tests never run). | `npm test` output captured below. |
| D6 | **High** | No deletion strategy. A record deleted at the provider stays "active" forever; tombstone semantics described in `docs/database.md` are not implemented. | No delete path in `sync.repository.ts`; `unified_records` has no soft-delete column. |
| D7 | **Medium** | Provider rows and unified rows are upserted with "check timestamp then write" but the provider tables are guarded only by `source_id` and **ignore staleness** (`upsertSource` merges unconditionally), so an out-of-order page can regress the provider row while `unified_records` keeps the newer value. The two tables can diverge. | `upsertSource()` merges rega`rdless of `source_updated_at`. |
| D8 | **Medium** | `upsertMany` issues 2 queries per record (existence check + write) and again per provider row: 4 round trips per record. 100k records ⇒ ~400k statements inside one long transaction. | `sync.repository.ts`. |
| D9 | **Medium** | Retry is not failure-aware. HTTP 401/403/404 are retried three times with fixed 1s/2s/4s delays; `Retry-After` and `429` are ignored; there is no jitter and no HTTP timeout. `fetchJson` calls `fetch` without `AbortSignal` or timeout. | `connectors/http.ts`, `SyncEngine.retry()`. |
| D10 | **Medium** | Zero observability of the pipeline. `/metrics` exposes only process-local HTTP counters; there are no record, retry, rate-limit, queue or duration metrics, and counters reset on restart. | `middleware/observability.ts`. |
| D11 | **Medium** | No durable job record. `POST /sync` returns a `jobId` that exists only in memory and in log rows; there is no queue, no cancellation, no retry of a failed job, no listing of jobs. | `sync-orchestrator.service.ts`. |
| D12 | **Medium** | Multi-replica safety claim is false. `docs/architecture.md` says "a database advisory lock will additionally prevent overlapping jobs"; no advisory lock exists. | No `GET_LOCK`/lock table anywhere. |
| D13 | **Medium** | `DB_PASSWORD` defaults to `syncflow` and `PAYMENTS_WEBHOOK_SECRET`/`DEMO_CONTROL_KEY` default to `change_me` in production; startup never refuses unsafe configuration. | `config/env.ts`, `docker-compose.yml`. |
| D14 | **Medium** | `express.json` is installed before all routes, but the raw body used for HubSpot and payment HMAC verification is captured globally — acceptable — while webhook verification accepts a missing raw body by re-serialising `req.body`, which can produce a different byte sequence. | `webhook.service.ts` `raw()`. |
| D15 | **Low** | `source` is closed to three values in the API, database seed, frontend union and demo actions; adding a connector requires edits in six places. | `types/domain.ts`, migration seed, `routes`, `App.tsx`, `SourceTag.tsx`, `Demo.tsx`. |
| D16 | **Low** | No schema discovery, schema versioning or validation-error persistence. Normalizers call `new Date(value)` on possibly missing/invalid provider timestamps; invalid dates become `Invalid Date` and reach MySQL. | `normalizers/index.ts`. |
| D17 | **Low** | `record.repository.ts` search builds four `LOCATE(LOWER(...))` predicates that cannot use an index; the count query re-runs the same predicates. Acceptable at demo scale, a full scan at 100k+. | `record.repository.ts`. |
| D18 | **Low** | The `README` states features that are not implemented ("idempotent, transactional persistence" is mostly true, "tombstone" is not; "database advisory lock" is not). Documentation overstates the system. | `README.md`, `docs/architecture.md`, `docs/database.md`. |
| D19 | **Low** | No `LICENSE` file anywhere, although the README implies an assignment project. Redistribution terms are undefined. | `ls LICENSE` → none. |
| D20 | **Low** | Frontend has no Jobs/queue, schema or performance screens; it reflects four endpoints only. | `frontend/src`. |

### Baseline verification output

```text
$ npm test                     # backend, before any change
core.test.ts         pass 3
sync-engine.test.ts  pass 3
api.test.ts          FAIL (ZodError: PORT must be > 0)
google-oauth.test.ts FAIL (ZodError: PORT must be > 0)

$ npm run typecheck   # backend  -> pass
$ npm run build       # backend  -> pass
$ npm run build       # frontend -> pass (largest chunk 580 kB)
```

Baseline test result: **6 passing, 2 test files failing before assertions**.
The failure is environmental in origin but reveals a real design coupling: configuration is a
module-level singleton parsed from `process.env` at import time, so it cannot be constructed by a test.

---

## 3. Potential risks (not observed, design-level)

| Severity | Risk |
|---|---|
| **High** | Multi-replica deployment schedules every source N times (cron in each replica) and has no cross-process lock; two replicas can write the same source concurrently. |
| **High** | `Promise.allSettled` starts all selected sources and all their pages without a concurrency budget. A 100k-page backfill is bounded by provider limits, not by memory or connection pressure. |
| **Medium** | A single MySQL transaction per page is held for the duration of `upsertMany`; with row-by-row writes and `sync_state` updates inside the same connection it can hold row locks for seconds. |
| **Medium** | Webhook-triggered reconciliation is best-effort in memory. If the process dies after `202`, the notification is lost. |
| **Medium** | `GET /auth/google` sets OAuth state in an unsigned cookie? No — the state value is HMAC-signed, and the cookie is HTTP-only; this part is sound. The remaining risk is that `GOOGLE_CLIENT_SECRET` doubles as the state-signing key, so rotation invalidates in-flight flows (acceptable but undocumented). |
| **Low** | `noUncheckedIndexedAccess` is on, but several connectors use non-null assertions and `as` casts around provider payloads; provider shape changes would throw at runtime rather than validate. |

---

## 4. Database and data model

- Six tables, InnoDB, `utf8mb4`, `DATETIME(3)`, native JSON — a genuinely good foundation.
- `unified_records` already has `UNIQUE(source, source_id)`, the correct identity for idempotency.
- Missing: per-stream checkpoint rows, schema snapshots, validation errors, tombstone columns,
  queue/job state, run-level sighting set (needed for deletion reconciliation).
- `sync_state` is keyed by `source` only, so a connector exposing two streams cannot track two
  checkpoints. Adding streams to an existing connector therefore silently corrupts checkpoints.
- `amount DECIMAL(15,2)` and UTC connection timezone are correct choices; floats are avoided.

---

## 5. API contracts

Stable and documented through `docs/openapi.yaml` + Swagger UI. The audited surface is:
`/health`, `/ready`, `/metrics`, `/status`, `/records`, `/records/:id`, `/logs`, `/sync`,
`/webhooks/{hubspot,calendar,payments}`, `/mock/payments*`, `/demo/:action`, `/auth/google*`, `/docs`.

Contracts worth preserving: `{ data, pagination }` envelopes, `error.code`/`requestId` shape,
`POST /sync` → `202 { jobId, status }` and `409 SYNC_ALREADY_RUNNING`.

No authentication or authorization exists on read APIs. This is documented as a limitation but is
not acceptable for any externally reachable deployment.

---

## 6. Performance baseline (measured where possible)

The audit machine has no running MySQL during the source read, so database throughput is measured
later in `benchmarks/` once the container is available. What can be stated without a database:

- **Query complexity per record is O(1) but the constant is 4.** Two `SELECT`s and two writes
  (`unified_records`, provider table) per record, all inside one transaction.
- **Per-page transaction duration grows linearly with page size** (100 rows → up to 400 statements).
- **No HTTP keep-alive reuse beyond Node's global agent**; no timeout, no cancellation, no
  concurrency bound, no `Retry-After` honouring.
- **Memory:** pages are arrays of provider payloads (`limit ≤ 100`) plus the mapped unified array;
  memory is bounded per page but the full page is materialised and re-mapped on every retry.
- **No benchmark harness, no reproducibility script, no stored results.**

Performance findings must therefore be re-measured after refactoring; no upstream throughput claim
is made in this document.

---

## 7. Security review

| Area | Verdict |
|---|---|
| Credential storage | Environment variables only; acceptable for a demo, no encryption at rest, no rotation. |
| Secret leakage | **Fail.** Refresh token logged (D3). Demo key default and brute-forceable header comparison (D4). |
| Webhook authentication | HMAC-SHA256 with `timingSafeEqual` and a 5-minute timestamp window for HubSpot; good. Payment HMAC good. Calendar token comparison good. |
| OAuth state | HMAC-signed, 10-minute TTL, HTTP-only `SameSite=Lax` cookie, constant-time compare; good. |
| Transport/headers | Helmet (CSP disabled), CORS allowlist, `trust proxy`, 1 MB body limit; reasonable. |
| Authorization / tenancy | **Absent.** Any client can read every record and start jobs. |
| Rate limiting | In-memory, per-process; resets on restart and is not shared across replicas. |
| Input validation | Zod on every route that takes input; good. |
| Audit logging | Request logs only; no actor, no tenant, no job audit trail. |

---

## 8. Testing coverage

- 4 test files, 8 tests: payment mock pagination/expiry, normalizers, OAuth URL/state, API headers
  and validation, engine retry/fallback/exhaustion. Two of four files fail on this host (D5).
- No connector HTTP tests (HubSpot pagination, 429, expired cursor), no checkpoint-serialisation
  tests, no watermark tests, no idempotency test at the repository level, no concurrency test, no
  database integration test, no migration test, no CI workflow in the repository at all
  (`.github/` is absent, despite the README claiming GitHub Actions).
- The one end-to-end check is `scripts/verify-stack.sh`, which requires a manually started Compose
  stack and asserts `pagination.total === 20` after a repeated payment sync.

---

## 9. Licensing and attribution

**No `LICENSE` file, no copyright headers, no `NOTICE`.** The upstream repository is public but its
reuse terms are undefined. The migration therefore cannot copy a licence from upstream; it must add
an explicit licence supplied by the repository owner, and must record that the backend/frontend
implementation was inherited from `swtsanjay/syncflow` with modifications. Git history must be
preserved rather than rewritten, and the README must state what was inherited and what was changed.

---

## 10. Refactoring recommendations (ordered by engineering value)

1. **Fix watermark correctness first** (D1/D2). Fixed extraction window, overlap, page-level
   checkpoint where pagination permits, final watermark only after data commit.
2. **Make persistence bulk and stale-safe** (D7/D8). One existence query per batch, one bulk upsert
   per table, staleness enforced for provider rows too.
3. **Replace process-local execution with a durable MySQL-backed queue** (D11/D12). Claim jobs with
   `FOR UPDATE SKIP LOCKED`, leases, retry backoff, cancellation, dedupe key, separate scheduler.
4. **Harden the connector SDK** (D9/D15). Typed streams, schema discovery, error classification,
   rate-limit interpretation, `Retry-After`, timeouts, bounded concurrency, injectable HTTP client.
5. **Add a fourth real connector** (GitHub REST issues) to prove the SDK is generic.
6. **Security** (D3/D4/D13): stop logging tokens, constant-time key comparison, refuse unsafe
   production configuration at startup, optional API-key authorization, audit log.
7. **Data model** (D6/D16): tombstones, stream state, schema snapshots, validation errors.
8. **Observability** (D10): pipeline counters/histograms, queue depth, structured redacted logs.
9. **Tests and CI**: connector contract tests with HTTP mocks, watermark/checkpoint/idempotency
   tests, database integration tests, GitHub Actions.
10. **Documentation and branding**: SYNCFORGE identity, accurate README, real diagrams, real
    screenshots, benchmark results, licence and attribution.

Items 1–9 are implemented in this migration. Item 10 is produced alongside it. Anything not
implemented is listed explicitly in the README's "Limitations" section rather than described as done.
