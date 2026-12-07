# Contributing to SYNCFORGE

## Ground rules

1. **Never fabricate results.** Benchmarks, screenshots, provider behaviour and test output must
   come from a command that was actually run. Say "not measured" instead of estimating.
2. **Keep the connector boundary.** Providers implement the `Connector` interface from
   `backend/src/connectors/sdk.ts`; they do not touch Knex, Express or the queue.
3. **Checkpoints are correctness, not convenience.** A page's data and its checkpoint commit in the
   same transaction, and a watermark only advances when the final page commits.
4. **No secrets in Git.** Credentials live in `backend/.env` (ignored) or the deployment secret
   store. `APP_SECRETS_DIR` output is ignored too.

## Local setup

```bash
# MySQL 8.4 on port 3307 (or point DB_* at your own instance)
docker run -d --name syncforge-mysql \
  -e MYSQL_DATABASE=syncforge -e MYSQL_USER=syncforge -e MYSQL_PASSWORD=syncforge_local \
  -e MYSQL_ROOT_PASSWORD=syncforge_root_local -p 3307:3306 mysql:8.4

cp backend/.env.example backend/.env      # set DB_PORT=3307 and real credentials
cd backend && npm ci && npm run migrate && npm run dev
cd ../frontend && npm ci && npm run dev   # http://localhost:5173
```

A second terminal runs the worker and a third the scheduler when you want the full topology:

```bash
cd backend && npm run dev:worker
cd backend && npm run dev:scheduler
```

## Checks before opening a pull request

```bash
cd backend
npm run typecheck
npm test            # unit tests, no database required
npm run test:db     # integration tests, needs MySQL and a migrated schema
npm run build

cd ../frontend
npm run build
```

Database tests create and delete their own rows (`bench-`, `itest-` prefixed identities); they do not
truncate shared tables.

## Adding a connector

1. Implement `Connector` in `backend/src/connectors/<provider>.connector.ts`:
   `streams`, `extract`, `normalize`, `checkpointKey`, `classifyError`, `validateConnection`,
   `discoverSchema`, optional `rateLimitDelayMs`.
2. Register it once in `backend/src/connectors/registry.ts`.
3. Add the source to `backend/src/types/domain.ts` and a provider table migration if the payload
   needs first-class columns.
4. Add contract tests using an injected fake `HttpClient` (see `backend/test/github.test.ts`).
5. Document pagination, rate limits, incremental semantics and every unsupported case in the README
   connector table and in `docs/API.md`.

## Commit style

Imperative, scoped subjects (`queue: reclaim expired leases`), with a body explaining the failure
mode being fixed. Reference audit findings (`D7`) where relevant.
