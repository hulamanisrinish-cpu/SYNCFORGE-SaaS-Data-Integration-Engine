# SYNCFORGE backend

API, worker and scheduler for the SYNCFORGE synchronization engine.

```bash
npm ci
npm run migrate        # needs a running MySQL and backend/.env
npm run dev            # API + in-process worker
npm run dev:worker     # separate worker process
npm run dev:scheduler  # separate scheduler process
```

Checks: `npm run typecheck`, `npm test`, `npm run test:db` (needs MySQL), `npm run build`.

Entry points: `src/server.ts` (HTTP API), `src/worker-entry.ts` (queue worker),
`src/scheduler-entry.ts` (cron). Full documentation lives in the repository root:
[README](../README.md), [architecture](../docs/architecture.md), [API](../docs/API.md),
[database](../docs/DATABASE.md), [security](../docs/SECURITY.md),
[performance](../docs/PERFORMANCE.md).
