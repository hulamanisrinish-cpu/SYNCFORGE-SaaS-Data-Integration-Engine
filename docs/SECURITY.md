# Security model

## What is protected

| Surface | Control |
|---|---|
| Google refresh token | Written to `$APP_SECRETS_DIR/google-refresh-token.txt` with `0600`, directory `0700`; never logged, never returned in a response |
| HubSpot webhooks | Signature v3 HMAC plus a five-minute timestamp window, constant-time comparison |
| Payment webhooks | HMAC-SHA256 over the raw body, constant-time comparison |
| Calendar webhooks | `X-Goog-Channel-Token` comparison in constant time |
| Demo controls | Disabled by default; `x-demo-key` compared in constant time; server refuses weak keys in production |
| Read/write API | Optional `ADMIN_API_KEY` (`x-api-key`) — coarse, single-key authorisation |
| OAuth state | HMAC-signed, 10-minute TTL, HTTP-only `SameSite=Lax` cookie, constant-time verification |
| HTTP | Helmet headers, CORS allowlist (`FRONTEND_ORIGIN`), 1 MB JSON limit, request IDs, rate limits |
| Startup | `assertProductionSafety` refuses to boot with weak DB/webhook/demo secrets or non-HTTPS frontend origin |
| Audit | `audit_log` records job enqueue, cancel, retry, schema discovery and demo actions |

## What is not protected

- **There is no end-user authentication, session or multi-tenancy.** Every record is visible to any
  caller that can reach the API. Do not expose this build to the public internet without an
  authenticating reverse proxy or the `ADMIN_API_KEY` gate plus network controls.
- **Provider tokens live in environment variables** (or a one-time file). There is no vault, no
  rotation, no per-tenant credential isolation.
- **Rate limits are per process and in memory.** Multiple replicas multiply the effective limit.
- **The audit log is best-effort.** A failed insert is logged but does not fail the request.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Contact the repository owner
(@hulamanisrinish-cpu) privately with reproduction steps, the affected endpoint and the version
(`backend/package.json`). Acknowledgement target: 72 hours.

## Hardening checklist before any public deployment

1. Set `NODE_ENV=production` so `assertProductionSafety` runs.
2. Use 32+ character random secrets for `DB_PASSWORD`, `PAYMENTS_WEBHOOK_SECRET`, `DEMO_CONTROL_KEY`
   and `ADMIN_API_KEY`; disable demo controls if they are not needed.
3. Terminate TLS in front of the API and set `FRONTEND_ORIGIN` to the HTTPS origin.
4. Run the API, worker and scheduler as separate processes with a least-privilege MySQL user.
5. Rotate the Google refresh token after moving it into a secret manager, then delete the hand-off file.
6. Put the API behind an authenticating proxy until real tenancy lands.
7. Add a retention job for `sync_logs`, `data_validation_errors`, `audit_log` and `sync_run_records`.
