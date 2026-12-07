import type { Knex } from 'knex';
import { createConnector } from '../connectors/registry';
import type { Connector } from '../connectors/sdk';
import { SyncRepository } from '../database/repositories/sync.repository';
import { logger } from '../observability/logger';
import * as metrics from '../observability/metrics';
import { SyncCancelledError, SyncEngine } from '../synchronization/sync-engine';
import type { Source } from '../types/domain';
import { mapLimit, sleep } from '../utils/async';
import { messageOf, truncate } from '../utils/text';
import { JobRepository, type SyncJob } from './job.repository';
import { LockRepository } from './locks';

export interface WorkerOptions {
  db: Knex;
  workerId: string;
  pollMs: number;
  leaseMs: number;
  pageSize: number;
  retryDelaysMs: number[];
  jobTimeoutMs: number;
  sourceConcurrency?: number;
}

interface SourceOutcome {
  source: Source;
  stream: string;
  status: 'success' | 'failed' | 'skipped';
  fetched?: number;
  inserted?: number;
  updated?: number;
  deleted?: number;
  retries?: number;
  fallback?: boolean;
  durationMs?: number;
  error?: string;
  classification?: string;
}

export class SyncWorker {
  private readonly jobs: JobRepository;
  private readonly locks: LockRepository;
  private readonly log;

  constructor(private readonly options: WorkerOptions) {
    this.jobs = new JobRepository(options.db);
    this.locks = new LockRepository(options.db);
    this.log = logger.child({ workerId: options.workerId });
  }

  /** Claims and processes at most one job. Returns true when work was done. */
  async tick(): Promise<boolean> {
    const reclaimed = await this.jobs.reclaimExpired();
    if (reclaimed > 0) this.log.warn('leases_reclaimed', { count: reclaimed });
    const job = await this.jobs.claim(this.options.workerId, this.options.leaseMs);
    if (!job) return false;
    await this.process(job);
    return true;
  }

  async start(signal: AbortSignal): Promise<void> {
    this.log.info('worker_started', { pollMs: this.options.pollMs });
    metrics.activeWorkers.set({ worker: this.options.workerId }, 1);
    while (!signal.aborted) {
      try {
        const worked = await this.tick();
        if (!worked) await sleep(this.options.pollMs, signal);
      } catch (error) {
        if (signal.aborted) break;
        this.log.error('worker_tick_failed', { error });
        await sleep(this.options.pollMs, signal).catch(() => undefined);
      }
    }
    metrics.activeWorkers.set({ worker: this.options.workerId }, 0);
    this.log.info('worker_stopped');
  }

  async process(job: SyncJob): Promise<void> {
    const started = Date.now();
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(new Error(`job timed out after ${this.options.jobTimeoutMs}ms`)), this.options.jobTimeoutMs);
    const heartbeat = setInterval(() => {
      void this.jobs.heartbeat(job.id, this.options.workerId, this.options.leaseMs).catch((error) => this.log.error('heartbeat_failed', { error }));
    }, Math.max(1_000, Math.floor(this.options.leaseMs / 3)));
    const jobLog = this.log.child({ jobId: job.id });
    jobLog.info('job_started', { sources: job.sources, attempt: job.attempts });

    let outcomes: SourceOutcome[] = [];
    let cancelled = false;
    try {
      outcomes = await mapLimit(job.sources, this.options.sourceConcurrency ?? 2, (source) =>
        this.runSource(job, source, abort.signal),
      );
      if (abort.signal.aborted && abort.signal.reason instanceof Error && /timed out/.test(abort.signal.reason.message)) {
        throw abort.signal.reason;
      }
    } catch (error) {
      if (error instanceof SyncCancelledError) {
        cancelled = true;
      } else {
        jobLog.error('job_failed', { error });
        await this.jobs.fail(job.id, this.options.workerId, messageOf(error), true);
        metrics.jobEvents.inc({ status: 'failed' });
        clearTimeout(timeout);
        clearInterval(heartbeat);
        return;
      }
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
    }

    if (cancelled || (await this.jobs.isCancelRequested(job.id))) {
      await this.jobs.markCancelled(job.id, this.options.workerId);
      metrics.jobEvents.inc({ status: 'cancelled' });
      jobLog.info('job_cancelled', { durationMs: Date.now() - started });
      return;
    }

    const failures = outcomes.filter((outcome) => outcome.status === 'failed');
    if (failures.length > 0) {
      const retryable = failures.every((failure) => failure.classification === 'transient' || failure.classification === 'rate_limited');
      const message = truncate(failures.map((failure) => `${failure.source}/${failure.stream}: ${failure.error}`).join('; '));
      const next = await this.jobs.fail(job.id, this.options.workerId, message, retryable);
      metrics.jobEvents.inc({ status: next?.status === 'queued' ? 'retried' : 'failed' });
      jobLog.warn('job_failed', { message, retryable, nextStatus: next?.status });
      return;
    }

    await this.jobs.succeed(job.id, this.options.workerId, { durationMs: Date.now() - started, outcomes });
    metrics.jobEvents.inc({ status: 'succeeded' });
    jobLog.info('job_completed', { durationMs: Date.now() - started, outcomes });
  }

  private async acquireSourceLock(lockName: string, signal: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + Math.min(this.options.leaseMs, 30_000);
    for (;;) {
      if (await this.locks.acquire(lockName, this.options.workerId, this.options.leaseMs)) return true;
      if (signal.aborted || Date.now() >= deadline) return false;
      await sleep(1_000, signal).catch(() => undefined);
    }
  }

  private async runSource(job: SyncJob, source: Source, signal: AbortSignal): Promise<SourceOutcome> {
    const lockName = `source:${source}`;
    const acquired = await this.acquireSourceLock(lockName, signal);
    if (!acquired) {
      // Contention is a retryable failure, never a silent success: the job must not report that a
      // source was synchronized when another worker still holds it.
      this.log.warn('source_locked', { source, jobId: job.id });
      return { source, stream: 'all', status: 'failed', classification: 'transient', error: 'source is locked by another worker' };
    }
    try {
      const connector = createConnector(source) as unknown as Connector<never>;
      const engine = new SyncEngine(new SyncRepository(this.options.db), {
        retryDelaysMs: this.options.retryDelaysMs,
        pageSize: this.options.pageSize,
      });
      const streamOutcomes: SourceOutcome[] = [];
      for (const stream of connector.streams) {
        try {
          const outcome = await engine.run({
            jobId: job.id,
            connector,
            stream: stream.name,
            signal,
            shouldAbort: () => this.jobs.isCancelRequested(job.id),
          });
          streamOutcomes.push({ ...outcome, status: 'success' });
        } catch (error) {
          if (error instanceof SyncCancelledError) throw error;
          const classification = connector.classifyError(error);
          this.log.error('source_failed', { source, stream: stream.name, jobId: job.id, classification, error });
          streamOutcomes.push({ source, stream: stream.name, status: 'failed', error: messageOf(error), classification });
        }
      }
      const failed = streamOutcomes.filter((outcome) => outcome.status === 'failed');
      if (failed.length > 0) return failed[0]!;
      const first = streamOutcomes[0];
      return first ?? { source, stream: 'none', status: 'skipped', error: 'connector exposes no streams' };
    } finally {
      await this.locks.release(lockName, this.options.workerId).catch((error) => this.log.error('lock_release_failed', { error, source }));
    }
  }
}
