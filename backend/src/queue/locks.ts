import type { Knex } from 'knex';

/**
 * Durable source lock.
 *
 * `GET_LOCK()` in MySQL is connection-scoped: Knex returns pooled connections, so a lock acquired
 * in one statement may be released implicitly before the next. This row-based lease is visible to
 * every replica, survives a worker restart and expires if a worker dies.
 */
export class LockRepository {
  constructor(private readonly db: Knex) {}

  async acquire(source: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = new Date();
    const expires = new Date(now.getTime() + ttlMs);
    await this.db('sync_locks').insert({ source, locked_by: owner, expires_at: expires, updated_at: now }).onConflict('source').ignore();
    const row = await this.db('sync_locks').where({ source }).first();
    if (!row) return false;
    if (row.locked_by === owner) {
      await this.db('sync_locks').where({ source, locked_by: owner }).update({ expires_at: expires, updated_at: now });
      return true;
    }
    // Reclaim only if the current lease has expired, and only if nobody else reclaimed it first.
    if (new Date(row.expires_at).getTime() < now.getTime()) {
      const updated = await this.db('sync_locks')
        .where({ source, locked_by: String(row.locked_by) })
        .where('expires_at', '<', now)
        .update({ locked_by: owner, expires_at: expires, updated_at: now });
      if (Number(updated) > 0) return true;
    }
    return false;
  }

  async heartbeat(source: string, owner: string, ttlMs: number): Promise<void> {
    await this.db('sync_locks')
      .where({ source, locked_by: owner })
      .update({ expires_at: new Date(Date.now() + ttlMs), updated_at: new Date() });
  }

  async release(source: string, owner: string): Promise<void> {
    await this.db('sync_locks').where({ source, locked_by: owner }).del();
  }

  async list(): Promise<Array<{ source: string; lockedBy: string; expiresAt: Date }>> {
    const rows = await this.db('sync_locks').select('*');
    return (rows as Array<Record<string, unknown>>).map((row) => ({ source: String(row.source), lockedBy: String(row.locked_by), expiresAt: new Date(row.expires_at as string) }));
  }
}
