import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('hubspot_records', (t) => {
    t.bigIncrements('id').unsigned().primary(); t.string('source_id', 191).notNullable().unique();
    t.string('email', 320).nullable().index(); t.string('first_name', 255).nullable(); t.string('last_name', 255).nullable();
    t.dateTime('source_updated_at', { precision: 3 }).notNullable().index(); t.json('raw_data').notNullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3)); t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
  });
  await knex.schema.createTable('calendar_records', (t) => {
    t.bigIncrements('id').unsigned().primary(); t.string('source_id', 191).notNullable().unique(); t.string('calendar_id', 255).notNullable().index();
    t.string('title', 500).nullable(); t.string('status', 64).nullable(); t.dateTime('starts_at', { precision: 3 }).nullable(); t.dateTime('ends_at', { precision: 3 }).nullable();
    t.dateTime('source_updated_at', { precision: 3 }).notNullable().index(); t.json('raw_data').notNullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3)); t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
  });
  await knex.schema.createTable('payment_records', (t) => {
    t.bigIncrements('id').unsigned().primary(); t.string('source_id', 191).notNullable().unique(); t.string('customer_name', 255).nullable(); t.string('email', 320).nullable().index();
    t.decimal('amount', 15, 2).notNullable(); t.string('currency', 3).notNullable(); t.string('status', 64).notNullable().index();
    t.dateTime('source_updated_at', { precision: 3 }).notNullable().index(); t.json('raw_data').notNullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3)); t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
  });
  await knex.schema.createTable('unified_records', (t) => {
    t.bigIncrements('id').unsigned().primary(); t.string('source', 32).notNullable(); t.string('source_id', 191).notNullable(); t.string('record_type', 32).notNullable().index();
    t.string('name', 255).nullable(); t.string('email', 320).nullable().index(); t.string('title', 500).nullable(); t.decimal('amount', 15, 2).nullable(); t.string('status', 64).nullable();
    t.dateTime('source_updated_at', { precision: 3 }).notNullable(); t.json('raw_data').notNullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3)); t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.unique(['source', 'source_id']); t.index(['source', 'source_updated_at']); t.index(['source', 'status']); t.index(['record_type', 'updated_at']);
  });
  await knex.schema.createTable('sync_state', (t) => {
    t.bigIncrements('id').unsigned().primary(); t.string('source', 32).notNullable().unique(); t.text('cursor').nullable(); t.text('sync_token').nullable();
    t.dateTime('watermark', { precision: 3 }).nullable(); t.dateTime('last_sync_at', { precision: 3 }).nullable(); t.string('last_status', 32).notNullable().defaultTo('never_synced');
    t.text('last_error').nullable(); t.json('metadata').nullable(); t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3)); t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
  });
  await knex.schema.createTable('sync_logs', (t) => {
    t.bigIncrements('id').unsigned().primary(); t.string('job_id', 36).notNullable(); t.string('source', 32).notNullable(); t.string('mode', 16).notNullable();
    t.dateTime('started_at', { precision: 3 }).notNullable(); t.dateTime('completed_at', { precision: 3 }).nullable(); t.bigInteger('duration_ms').unsigned().nullable();
    t.integer('records_fetched').unsigned().notNullable().defaultTo(0); t.integer('records_inserted').unsigned().notNullable().defaultTo(0); t.integer('records_updated').unsigned().notNullable().defaultTo(0);
    t.integer('retry_count').unsigned().notNullable().defaultTo(0); t.boolean('fallback_triggered').notNullable().defaultTo(false); t.string('status', 32).notNullable(); t.text('error').nullable();
    t.dateTime('created_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3)); t.dateTime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.fn.now(3));
    t.index(['job_id', 'source']); t.index(['source', 'started_at']); t.index(['status', 'started_at']);
  });
  await knex('sync_state').insert(['hubspot', 'calendar', 'payments'].map((source) => ({ source, last_status: 'never_synced' })));
}

export async function down(knex: Knex): Promise<void> {
  for (const table of ['sync_logs', 'sync_state', 'unified_records', 'payment_records', 'calendar_records', 'hubspot_records']) await knex.schema.dropTableIfExists(table);
}
