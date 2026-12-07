# API reference

Base URL: `http://127.0.0.1:3000` in development. Every response carries `X-Request-Id`; errors use
`{ "error": { "code": string, "message": string, "requestId": string } }`. The OpenAPI document is
served at `/docs/openapi.json` and rendered at `/docs`.

Authentication is intentionally out of scope for this release. When `ADMIN_API_KEY` is set, every
route except `/health`, `/ready`, `/metrics` and the webhook receivers requires `x-api-key`.

## System

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | Liveness, no database access |
| GET | `/ready` | Runs `SELECT 1` |
| GET | `/metrics` | Prometheus text format, includes queue depth from MySQL |
| GET | `/status` | Per-source state, record counts, failures, retries, stream checkpoints |
| GET | `/streams` | Connector catalog: source, streams, record type, checkpoint strategy |
| GET | `/streams?validate=true` | Adds `health` from `validateConnection()` (live provider probe) |

## Jobs and queue

| Method | Path | Notes |
|---|---|---|
| POST | `/sync` | Body `{ "sources"?: Source[] }`. Returns `202 { jobId, status, deduplicated }` |
| GET | `/jobs?page=&pageSize=&status=` | Newest first, `status` ∈ `queued,running,succeeded,failed,cancelled` |
| GET | `/jobs/:id` | Job plus its `sync_logs` rows |
| POST | `/jobs/:id/cancel` | Sets `cancel_requested`; a running job stops at the next checkpoint |
| POST | `/jobs/:id/retry` | Re-queues a finished job; `409` if an equivalent job is active |
| GET | `/queue` | `{ depth, locks }` — lock rows with owner and expiry |

Jobs are deduplicated by `(sorted sources, status ∈ {queued,running})`. Enqueueing the same source set
while a job is active returns the existing job with `deduplicated: true`.

## Records and logs

`GET /records` accepts `page` (≥1), `pageSize` (1–100), `search`, `source`, `recordType`, `status`,
`sortBy` (`sourceUpdatedAt`, `createdAt`, `name`, `amount`, `status`) and `sortOrder` (`asc`, `desc`).
Deleted records are excluded unless `includeDeleted=true`. Response:
`{ data, pagination: { page, pageSize, total, totalPages } }`.

`GET /records/:id` returns the normalised record plus `rawData`.
`GET /logs?page=&pageSize=&source=&status=&jobId=` lists execution logs.

## Schemas and data quality

| Method | Path | Notes |
|---|---|---|
| GET | `/schemas` | Latest discovered schema per `(source, stream)` with field list and version |
| GET | `/schema-changes` | Full discovery history, newest first |
| POST | `/schemas/:source/:stream/discover` | Re-samples records, stores a new version when fields change |
| GET | `/validation-errors?page=&pageSize=&source=` | Records rejected during normalisation/validation |
| GET | `/audit-log?page=&pageSize=` | Actor, action, target, metadata |

## Webhooks

| Method | Path | Verification |
|---|---|---|
| POST | `/webhooks/hubspot` | HubSpot signature v3 + five-minute timestamp window |
| POST | `/webhooks/calendar` | `X-Goog-Channel-Token` |
| POST | `/webhooks/payments` | HMAC-SHA256 of the raw body in `x-payments-signature` |

All three verify authenticity and then **enqueue** a job; they never synchronize inline. A `202`
means the notification is durable in MySQL, not that the sync finished.

## Google OAuth

`GET /auth/google` redirects to Google with offline access, explicit consent and read-only Calendar
scopes. State is HMAC-signed, stored in a 10-minute HTTP-only cookie and compared in constant time.
`GET /auth/google/callback` exchanges the code and writes the refresh token to
`$APP_SECRETS_DIR/google-refresh-token.txt` with `0600` permissions. The token is never logged and
never returned in an HTTP response.

## Demo controls

`POST /demo/:action` with `x-demo-key: $DEMO_CONTROL_KEY`. Disabled unless
`DEMO_CONTROLS_ENABLED=true`; the server refuses to start in production with a weak key while
controls are enabled.

Actions: `expire-hubspot-cursor`, `expire-calendar-token`, `expire-github-cursor`,
`duplicate-webhook`, `fail-hubspot`, `fail-calendar`, `fail-payments`, `fail-github`,
`reset-database` (destructive: deletes records, logs, jobs, locks and checkpoints).

## Mock payments

`GET /mock/payments` returns all 20 deterministic records; `GET /mock/payments/incremental?cursor=&limit=`
returns `{ data, nextCursor, hasMore }` and `410 CURSOR_EXPIRED` for an out-of-range cursor. This is a
mock source used to demonstrate cursor semantics without provider credentials.

## Rate limits

In-memory, per process: general reads `RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_MS` (default 300/60s),
`POST /sync` and webhooks have their own tighter buckets. Exceeding a bucket returns
`429 RATE_LIMITED` with `Retry-After`.
