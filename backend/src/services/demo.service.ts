import type { Knex } from 'knex';
import { normalizePayment } from '../normalizers';
import { mockPayments } from '../data/mock-records';
import { SyncRepository } from '../database/repositories/sync.repository';
import { faultInjector } from '../synchronization/faults';
import { sources, type Source } from '../types/domain';

const EXPIRABLE: Record<string, { source: Source; stream: string; checkpoint: Record<string, unknown> }> = {
  'expire-hubspot-cursor': { source: 'hubspot', stream: 'contacts', checkpoint: { cursor: 'expired-demo-cursor', watermark: new Date().toISOString(), windowStart: new Date().toISOString(), windowEnd: new Date().toISOString() } },
  'expire-calendar-token': { source: 'calendar', stream: 'events', checkpoint: { syncToken: 'expired-demo-token' } },
  'expire-github-cursor': { source: 'github', stream: 'issues', checkpoint: { cursor: '999999', watermark: new Date().toISOString() } },
};

export class DemoService {
  constructor(private readonly db: Knex) {}

  async run(action: string): Promise<void> {
    const expirable = EXPIRABLE[action];
    if (expirable) {
      const now = new Date();
      await this.db('stream_state')
        .insert({ source: expirable.source, stream: expirable.stream, checkpoint: JSON.stringify(expirable.checkpoint), cursor: (expirable.checkpoint.cursor as string | undefined) ?? null, sync_token: (expirable.checkpoint.syncToken as string | undefined) ?? null, updated_at: now })
        .onConflict(['source', 'stream'])
        .merge({ checkpoint: JSON.stringify(expirable.checkpoint), cursor: (expirable.checkpoint.cursor as string | undefined) ?? null, sync_token: (expirable.checkpoint.syncToken as string | undefined) ?? null, updated_at: now });
      await this.db('sync_state').where({ source: expirable.source }).update({ cursor: (expirable.checkpoint.cursor as string | undefined) ?? null, sync_token: (expirable.checkpoint.syncToken as string | undefined) ?? null, updated_at: now });
      return;
    }
    if (action === 'duplicate-webhook') {
      const repository = new SyncRepository(this.db);
      const payment = { ...mockPayments[0]!, updatedAt: new Date().toISOString() };
      await repository.upsertMany([normalizePayment(payment)]);
      await repository.upsertMany([normalizePayment(payment)]);
      return;
    }
    if (action.startsWith('fail-')) {
      const source = action.slice(5) as Source;
      if (!sources.includes(source)) throw new Error(`Unknown source "${source}"`);
      faultInjector.arm(source);
      return;
    }
    if (action === 'reset-database') {
      await this.db.transaction(async (trx) => {
        await trx('unified_records').del();
        await trx('hubspot_records').del();
        await trx('calendar_records').del();
        await trx('payment_records').del();
        await trx('github_records').del();
        await trx('sync_logs').del();
        await trx('sync_jobs').del();
        await trx('sync_run_records').del();
        await trx('sync_locks').del();
        await trx('data_validation_errors').del();
        await trx('sync_state').update({ cursor: null, sync_token: null, watermark: null, last_sync_at: null, last_status: 'never_synced', last_error: null, metadata: null, updated_at: new Date() });
        await trx('stream_state').update({ cursor: null, sync_token: null, watermark: null, checkpoint: null, last_sync_at: null, last_status: 'never_synced', last_error: null, updated_at: new Date() });
      });
      return;
    }
    throw new Error(`Unknown demo action "${action}"`);
  }
}
