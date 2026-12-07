import type { Knex } from 'knex';
import { logger } from '../observability/logger';
import { sources as allSources } from '../types/domain';
import { JobRepository } from './job.repository';
import { LockRepository } from './locks';

export interface ScheduleResult {
  scheduled: boolean;
  jobId?: string;
  reason?: string;
}

/**
 * Schedules one synchronization job. The scheduler never synchronises anything itself: it writes a
 * durable job and returns. A leader lock plus the queue's unique active-dedupe key make it safe to
 * run this from several replicas.
 */
export async function scheduleOnce(db: Knex, owner = `scheduler-${process.pid}`): Promise<ScheduleResult> {
  const jobs = new JobRepository(db);
  const locks = new LockRepository(db);
  const locked = await locks.acquire('scheduler', owner, 30_000);
  if (!locked) return { scheduled: false, reason: 'another scheduler replica holds the leader lock' };
  try {
    if (await jobs.hasActive()) return { scheduled: false, reason: 'a job is already queued or running' };
    const { job, deduplicated } = await jobs.enqueue({ sources: [...allSources], requestedBy: owner });
    if (deduplicated) return { scheduled: false, jobId: job.id, reason: 'an equivalent job is already active' };
    logger.info('scheduled_job', { jobId: job.id, sources: job.sources, scheduler: owner });
    return { scheduled: true, jobId: job.id };
  } finally {
    await locks.release('scheduler', owner).catch(() => undefined);
  }
}
