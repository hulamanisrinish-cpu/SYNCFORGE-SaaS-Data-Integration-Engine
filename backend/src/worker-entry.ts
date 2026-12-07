import { assertProductionSafety, loadEnv } from './config/env';
import { closeDatabase, getDatabase } from './database/connection';
import { logger } from './observability/logger';
import { setLogLevel } from './observability/logger';
import { SyncWorker } from './queue/worker';

async function main(): Promise<void> {
  const env = loadEnv();
  setLogLevel(env.LOG_LEVEL);
  assertProductionSafety(env);
  await getDatabase().raw('SELECT 1');
  const abort = new AbortController();
  const worker = new SyncWorker({
    db: getDatabase(),
    workerId: env.WORKER_ID ?? `worker-${process.pid}`,
    pollMs: env.SYNC_WORKER_POLL_MS,
    leaseMs: env.SYNC_LEASE_MS,
    pageSize: env.SYNC_PAGE_SIZE,
    retryDelaysMs: env.SYNC_RETRY_DELAYS_MS.split(',').map(Number).filter((value) => Number.isFinite(value) && value >= 0),
    jobTimeoutMs: env.SYNC_JOB_TIMEOUT_MS,
  });
  const shutdown = (signal: string) => {
    logger.info('worker_shutdown_requested', { signal });
    abort.abort();
    setTimeout(() => {
      void closeDatabase().finally(() => process.exit(0));
    }, 500).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  await worker.start(abort.signal);
  await closeDatabase();
}

if (require.main === module) {
  void main().catch((error) => {
    logger.error('worker_startup_failed', { error });
    void closeDatabase().finally(() => process.exit(1));
  });
}
