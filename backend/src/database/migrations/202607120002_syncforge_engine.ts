import type { Knex } from 'knex';

const SOURCE_STREAM: Record<string, string> = { hubspot: 'contacts', calendar: 'events', payments: 'payments', github: 'issues' };

export async function up(knex: Knex): Promise<void> {
  // --- soft deletion + provenance on the unified table -------------------------------------
  await knex.schema.alterTable('unified_records', (t) => {
    t.string('stream', 64).notNullable().defaultTo('default');
    t.string('schema_version', 12).nullable();
    t.boolean('is_deleted').notNullable().defaultTo(false);
    t.dateTime('deleted_at', { precision: 3 }).nullable();
    t.index(['source', 'is_deleted'], 'unified_source_deleted_idx');
    t.index(['stream', 'source_updated_at'], 'unified_stream_updated_idx');
  });
  for (const [source, stream] of Object.entries(SOURCE_STREAM)) {
    await knex('unified_records').where({ source }).update({ stream });
  }

  await knex.schema.alterTable('sync_logs', (t) => {
    t.string('stream', 64).notNullable().defaultTo('default');
    t.integer('records_deleted').unsigned().notNullable().defaultTo(0);
  });

  // --- GitHub provider table ---------------------------------------------------------------
  await knex.schema.createTable('github_records', (t) => {
    t.bigIncrements('id').unsigned().primary();
    t.string('source_id', 191).notNullable().unique();
    t.integer('issue_number').unsigned().nullable().index();
    t.string('title', 500).nullable();
    t.string('author', 191).nullable();
    t.string('status', 64).nullable().index();
    t.string('html_url', 500).nullable();
    t.dateTime('closed_at', { precision: 3 }).nullable();
    t.dateTime('source_updated_at', { precision: 3 }).notNullable().index();
    t.json('raw_data').notNullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
  });

  // --- per-stream checkpoints --------------------------------------------------------------
  await knex.schema.createTable('stream_state', (t) => {
    t.bigIncrements('id').unsigned().primary();
    t.string('source', 32).notNullable();
    t.string('stream', 64).notNullable();
    t.text('cursor').nullable();
    t.text('sync_token').nullable();
    t.dateTime('watermark', { precision: 3 }).nullable();
    t.json('checkpoint').nullable();
    t.dateTime('last_sync_at', { precision: 3 }).nullable();
    t.string('last_status', 32).notNullable().defaultTo('never_synced');
    t.text('last_error').nullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.unique(['source', 'stream']);
  });

  const legacy = await knex('sync_state').select('*');
  for (const state of legacy as Array<Record<string, unknown>>) {
    const source = String(state.source);
    const stream = SOURCE_STREAM[source] ?? 'default';
    const checkpoint =
      state.cursor || state.sync_token || state.watermark
        ? {
            cursor: state.cursor ?? null,
            syncToken: state.sync_token ?? null,
            watermark: state.watermark ? new Date(state.watermark as string).toISOString() : null,
          }
        : null;
    await knex('stream_state').insert({
      source,
      stream,
      cursor: state.cursor ?? null,
      sync_token: state.sync_token ?? null,
      watermark: state.watermark ?? null,
      checkpoint: checkpoint ? JSON.stringify(checkpoint) : null,
      last_sync_at: state.last_sync_at ?? null,
      last_status: state.last_status ?? 'never_synced',
      last_error: state.last_error ?? null,
    });
  }

  // --- durable job queue -------------------------------------------------------------------
  await knex.schema.createTable('sync_jobs', (t) => {
    t.string('id', 36).primary();
    t.string('dedupe_key', 64).notNullable();
    t.string('active_dedupe_key', 64).nullable().unique();
    t.json('sources').notNullable();
    t.string('status', 16).notNullable().defaultTo('queued');
    t.integer('attempts').unsigned().notNullable().defaultTo(0);
    t.integer('max_attempts').unsigned().notNullable().defaultTo(3);
    t.dateTime('run_after', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.string('locked_by', 128).nullable();
    t.dateTime('locked_at', { precision: 3 }).nullable();
    t.dateTime('lease_expires_at', { precision: 3 }).nullable();
    t.dateTime('started_at', { precision: 3 }).nullable();
    t.dateTime('completed_at', { precision: 3 }).nullable();
    t.text('last_error').nullable();
    t.json('result').nullable();
    t.string('requested_by', 64).nullable();
    t.boolean('cancel_requested').notNullable().defaultTo(false);
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.index(['status', 'run_after'], 'sync_jobs_status_run_idx');
    t.index(['status', 'lease_expires_at'], 'sync_jobs_lease_idx');
  });

  // Durable, connection-independent source lock. A MySQL advisory lock is connection-scoped and
  // would be released the moment Knex returns the connection to the pool, so a row with an
  // expiring lease is used instead.
  await knex.schema.createTable('sync_locks', (t) => {
    t.string('source', 64).primary();
    t.string('locked_by', 128).notNullable();
    t.dateTime('expires_at', { precision: 3 }).notNullable();
    t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
  });

  await knex.schema.createTable('sync_run_records', (t) => {
    t.string('run_id', 36).notNullable();
    t.string('source', 32).notNullable();
    t.string('source_id', 191).notNullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.primary(['run_id', 'source_id']);
    t.index(['run_id', 'source']);
  });

  // --- schema discovery history ------------------------------------------------------------
  await knex.schema.createTable('stream_schemas', (t) => {
    t.bigIncrements('id').unsigned().primary();
    t.string('source', 32).notNullable();
    t.string('stream', 64).notNullable();
    t.string('version', 12).notNullable();
    t.json('fields').notNullable();
    t.integer('sample_size').unsigned().notNullable().defaultTo(0);
    t.dateTime('discovered_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.unique(['source', 'stream', 'version']);
    t.index(['source', 'stream', 'discovered_at'], 'stream_schemas_lookup_idx');
  });

  await knex.schema.createTable('data_validation_errors', (t) => {
    t.bigIncrements('id').unsigned().primary();
    t.string('source', 32).notNullable();
    t.string('stream', 64).notNullable();
    t.string('source_id', 191).nullable();
    t.string('job_id', 36).nullable();
    t.text('message').notNullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.index(['source', 'created_at'], 'validation_errors_source_idx');
  });

  await knex.schema.createTable('audit_log', (t) => {
    t.bigIncrements('id').unsigned().primary();
    t.string('actor', 64).notNullable().defaultTo('system');
    t.string('action', 64).notNullable();
    t.string('target', 191).nullable();
    t.json('metadata').nullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.index(['created_at'], 'audit_log_created_idx');
  });

  // --- fourth source -----------------------------------------------------------------------
  const existing = await knex('sync_state').where({ source: 'github' }).first();
  if (!existing) await knex('sync_state').insert({ source: 'github', last_status: 'never_synced' });
  const githubStream = await knex('stream_state').where({ source: 'github', stream: 'issues' }).first();
  if (!githubStream) await knex('stream_state').insert({ source: 'github', stream: 'issues', last_status: 'never_synced' });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('audit_log');
  await knex.schema.dropTableIfExists('data_validation_errors');
  await knex.schema.dropTableIfExists('stream_schemas');
  await knex.schema.dropTableIfExists('sync_run_records');
  await knex.schema.dropTableIfExists('sync_locks');
  await knex.schema.dropTableIfExists('sync_jobs');
  await knex.schema.dropTableIfExists('github_records');
  await knex.schema.dropTableIfExists('stream_state');
  await knex.schema.alterTable('sync_logs', (t) => {
    t.dropColumn('stream');
    t.dropColumn('records_deleted');
  });
  await knex.schema.alterTable('unified_records', (t) => {
    t.dropIndex(['source', 'is_deleted'], 'unified_source_deleted_idx');
    t.dropIndex(['stream', 'source_updated_at'], 'unified_stream_updated_idx');
    t.dropColumn('stream');
    t.dropColumn('schema_version');
    t.dropColumn('is_deleted');
    t.dropColumn('deleted_at');
  });
}
