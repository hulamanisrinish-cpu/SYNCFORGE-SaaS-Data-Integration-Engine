import { randomUUID } from 'node:crypto';
import { parseCheckpoint, type Connector, type StreamCheckpoint, type StreamDefinition } from '../connectors/sdk';
import { logger } from '../observability/logger';
import * as metrics from '../observability/metrics';
import { validateRecords } from '../schema/validation';
import { messageOf, truncate } from '../utils/text';
import type { Source, StreamState, SyncMode } from '../types/domain';
import { faultInjector } from './faults';
import type { SyncStore } from './types';

export class SyncCancelledError extends Error {
  constructor(message = 'Synchronization cancelled') {
    super(message);
    this.name = 'SyncCancelledError';
  }
}

export class SyncEngine {
  constructor(
    private readonly store: SyncStore,
    private readonly options: {
      retryDelaysMs: number[];
      pageSize: number;
      sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
      maxRetries?: number;
    },
  ) {}

  async run(input: {
    jobId: string;
    connector: Connector<never>;
    stream: string;
    signal?: AbortSignal;
    now?: Date;
    shouldAbort?: () => Promise<boolean>;
  }): Promise<{
    source: Source;
    stream: string;
    mode: SyncMode;
    fetched: number;
    inserted: number;
    updated: number;
    deleted: number;
    retries: number;
    fallback: boolean;
    durationMs: number;
  }> {
    const { jobId, connector, stream } = input;
    const source = connector.source;
    const definition = this.streamDefinition(connector, stream);
    const startedAt = Date.now();
    const log = logger.child({ jobId, source, stream });
    const state = await this.store.loadState(source, stream);
    let mode: SyncMode = this.initialMode(definition, state);
    let fallback = false;
    let retries = 0;
    let fetched = 0;
    let inserted = 0;
    let updated = 0;
    let deleted = 0;
    const logId = await this.store.startLog(jobId, source, stream, mode);
    await this.store.beginRun({ runId: jobId, source, stream, mode });

    let committed: StreamCheckpoint | null = mode === 'incremental' ? parseCheckpoint(state?.checkpoint) : null;
    let finalCheckpoint: StreamCheckpoint | null = committed;
    let schemaVersion: string | null = null;

    try {
      const schema = await connector.discoverSchema(stream, input.signal).catch((error: unknown) => {
        log.warn('schema_discovery_failed', { error });
        return null;
      });
      if (schema) {
        const recorded = await this.store.recordSchema({ source, stream, fields: schema.fields, version: schema.version, sampleSize: schema.sampleSize });
        schemaVersion = recorded.version;
        if (recorded.changed) log.warn('schema_changed', { version: recorded.version, changes: recorded.changes });
      }

      for (;;) {
        if (input.shouldAbort && (await input.shouldAbort())) throw new SyncCancelledError();
        if (input.signal?.aborted) throw new SyncCancelledError();
        try {
          if (faultInjector.consume(source)) throw new Error(`Demo-injected failure for ${source}`);
          const now = input.now ?? new Date();
          let lastPageCheckpoint: StreamCheckpoint | null = null;
          for await (const page of connector.extract({
            stream,
            mode,
            checkpoint: committed,
            pageSize: this.options.pageSize,
            now,
            signal: input.signal,
          })) {
            if (input.shouldAbort && (await input.shouldAbort())) throw new SyncCancelledError();
            if (input.signal?.aborted) throw new SyncCancelledError();
            fetched += page.records.length;
            metrics.recordsFetched.inc({ source, mode }, page.records.length);
            const normalised = page.records.map((record) => connector.normalize(record, stream));
            const validated = validateRecords(normalised);
            if (validated.errors.length > 0) {
              await this.store.recordValidationErrors(
                validated.errors.map((error) => ({ source, stream, sourceId: error.sourceId, jobId, message: error.message })),
              );
              metrics.recordsRejected.inc({ source }, validated.errors.length);
            }
            const checkpointForPage = definition.checkpointStrategy === 'page' ? page.checkpoint : null;
            const persisted = await this.store.persistPage({
              runId: jobId,
              source,
              stream,
              records: validated.valid,
              checkpoint: checkpointForPage,
              deletedIds: page.deletedIds ?? [],
              schemaVersion,
            });
            inserted += persisted.inserted;
            updated += persisted.updated;
            deleted += persisted.deleted;
            metrics.recordsInserted.inc({ source }, persisted.inserted);
            metrics.recordsUpdated.inc({ source }, persisted.updated);
            metrics.recordsDeleted.inc({ source }, persisted.deleted);
            metrics.syncPages.inc({ source, stream });
            if (checkpointForPage) committed = checkpointForPage;
            lastPageCheckpoint = page.checkpoint;
            if (!page.hasMore) break;
            log.debug('page_persisted', { pages: committed?.pages ?? null, fetched });
          }
          finalCheckpoint = definition.checkpointStrategy === 'page' ? lastPageCheckpoint ?? committed : lastPageCheckpoint ?? committed;
          break;
        } catch (error) {
          if (error instanceof SyncCancelledError) throw error;
          const classification = connector.classifyError(error);
          metrics.connectorErrors.inc({ source, class: classification });
          const isExpired = classification === 'invalid_checkpoint';
          if (isExpired && mode === 'incremental') {
            metrics.expiredCheckpoints.inc({ source });
            log.warn('checkpoint_expired_fallback_to_full', { error: messageOf(error) });
            fallback = true;
            mode = 'full';
            fetched = 0;
            inserted = 0;
            updated = 0;
            deleted = 0;
            committed = null;
            finalCheckpoint = null;
            await this.store.beginRun({ runId: jobId, source, stream, mode });
            continue;
          }
          const retryable = classification === 'transient' || classification === 'rate_limited';
          const delay = this.options.retryDelaysMs[retries];
          if (!retryable || delay === undefined || retries >= (this.options.maxRetries ?? this.options.retryDelaysMs.length)) throw error;
          retries += 1;
          metrics.syncRetries.inc({ source, class: classification });
          log.warn('retrying_after_error', { attempt: retries, delayMs: delay, error: messageOf(error) });
          await (this.options.sleep ?? defaultSleep)(delay, input.signal);
        }
      }

      const completion = await this.store.completeRun({ runId: jobId, source, stream, checkpoint: finalCheckpoint, mode });
      deleted += completion.deleted;
      if (completion.deleted > 0) metrics.recordsDeleted.inc({ source }, completion.deleted);
      const durationMs = Date.now() - startedAt;
      await this.store.finishLog(logId, { source, mode, status: 'success', fetched, inserted, updated, deleted, retries, fallback, durationMs });
      metrics.syncDuration.observe({ source, mode, status: 'success' }, durationMs);
      log.info('sync_completed', { mode, fetched, inserted, updated, deleted, retries, fallback, durationMs, schemaVersion });
      return { source, stream, mode, fetched, inserted, updated, deleted, retries, fallback, durationMs };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message = truncate(messageOf(error));
      await this.store.finishLog(logId, { source, mode, status: 'failed', fetched, inserted, updated, deleted, retries, fallback, durationMs, error: message });
      metrics.syncDuration.observe({ source, mode, status: 'failed' }, durationMs);
      log.error('sync_failed', { mode, error: message, retries, fallback, durationMs });
      throw error;
    }
  }

  private initialMode(definition: StreamDefinition, state: StreamState | null): SyncMode {
    if (!definition.supportsIncremental) return 'full';
    if (!state) return 'full';
    const checkpoint = parseCheckpoint(state.checkpoint);
    const hasCursor = Boolean(checkpoint?.cursor || checkpoint?.syncToken || checkpoint?.watermark);
    return hasCursor ? 'incremental' : 'full';
  }

  private streamDefinition(connector: Connector<never>, stream: string): StreamDefinition {
    const definition = connector.streams.find((candidate) => candidate.name === stream);
    if (!definition) throw new Error(`Connector ${connector.source} does not expose stream ${stream}`);
    return definition;
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new SyncCancelledError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SyncCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const newJobId = (): string => randomUUID();
