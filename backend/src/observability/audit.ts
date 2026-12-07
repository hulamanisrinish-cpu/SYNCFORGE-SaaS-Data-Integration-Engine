import type { Knex } from 'knex';
import { logger } from './logger';

export interface AuditEntry {
  actor: string;
  action: string;
  target?: string | null;
  metadata?: Record<string, unknown>;
}

/** Best-effort durable audit trail. A logging failure must never break the request it describes. */
export async function recordAudit(db: Knex, entry: AuditEntry): Promise<void> {
  try {
    await db('audit_log').insert({
      actor: entry.actor.slice(0, 64),
      action: entry.action.slice(0, 64),
      target: entry.target?.slice(0, 191) ?? null,
      metadata: entry.metadata ? JSON.stringify(entry.metadata) : null,
      created_at: new Date(),
    });
  } catch (error) {
    logger.error('audit_write_failed', { error, action: entry.action });
  }
}
