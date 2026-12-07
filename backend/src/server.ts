import { createApp } from './app';
import { assertProductionSafety, loadEnv } from './config/env';
import { closeDatabase, getDatabase } from './database/connection';
import { logger, setLogLevel } from './observability/logger';
import { SyncWorker } from './queue/worker';

async function main(): Promise<void> {
  const env = loadEnv();
  setLogLevel(env.LOG_LEVEL);
  assertProductionSafety(env);
  await getDatabase().raw('SELECT 1');
  const app = createApp(env);
  const server = app.listen(env.PORT, env.HOST, () => {
    logger.info('api_started', { port: env.PORT, host: env.HOST, environment: env.NODE_ENV, workerEnabled: env.SYNC_WORKER_ENABLED });
  });

  // The API process never schedules. Scheduling belongs to the dedicated scheduler process.
  // A local deployment MAY run a worker in-process; multi-replica deployments set
  // SYNC_WORKER_ENABLED=false and run `npm run worker` separately.
  const abort = new AbortController();
  const worker = env.SYNC_WORKER_ENABLED
    ? new SyncWorker({
        db: getDatabase(),
        workerId: env.WORKER_ID ?? `api-${process.pid}`,
        pollMs: env.SYNC_WORKER_POLL_MS,
        leaseMs: env.SYNC_LEASE_MS,
        pageSize: env.SYNC_PAGE_SIZE,
        retryDelaysMs: env.SYNC_RETRY_DELAYS_MS.split(',').map(Number).filter((value) => Number.isFinite(value) && value >= 0),
        jobTimeoutMs: env.SYNC_JOB_TIMEOUT_MS,
      })
    : null;
  if (worker) void worker.start(abort.signal);

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown_requested', { signal });
    abort.abort();
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    server.close(() => {
      void closeDatabase().finally(() => {
        clearTimeout(force);
        process.exit(0);
      });
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void main().catch((error) => {
  logger.error('api_startup_failed', { error });
  void closeDatabase().finally(() => process.exit(1));
});
