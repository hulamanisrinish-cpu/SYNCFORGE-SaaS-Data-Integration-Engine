import cron from 'node-cron';
import { assertProductionSafety, loadEnv } from './config/env';
import { closeDatabase, getDatabase } from './database/connection';
import { logger, setLogLevel } from './observability/logger';
import { scheduleOnce } from './queue/scheduler';

async function main(): Promise<void> {
  const env = loadEnv();
  setLogLevel(env.LOG_LEVEL);
  assertProductionSafety(env);
  if (!cron.validate(env.SYNC_CRON)) throw new Error(`Invalid SYNC_CRON expression: ${env.SYNC_CRON}`);
  await getDatabase().raw('SELECT 1');
  const owner = env.WORKER_ID ? `scheduler-${env.WORKER_ID}` : `scheduler-${process.pid}`;
  logger.info('scheduler_started', { cron: env.SYNC_CRON, timezone: env.SYNC_TIMEZONE, owner });

  const run = async () => {
    try {
      const result = await scheduleOnce(getDatabase(), owner);
      logger.info('scheduler_tick', { ...result });
    } catch (error) {
      logger.error('scheduler_tick_failed', { error });
    }
  };
  await run();
  const task = cron.schedule(env.SYNC_CRON, () => void run(), { timezone: env.SYNC_TIMEZONE });
  const shutdown = (signal: string) => {
    logger.info('scheduler_shutdown_requested', { signal });
    task.stop();
    void closeDatabase().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  void main().catch((error) => {
    logger.error('scheduler_startup_failed', { error });
    void closeDatabase().finally(() => process.exit(1));
  });
}
