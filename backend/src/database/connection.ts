import knex, { type Knex } from 'knex';
import { loadEnv } from '../config/env';

let connection: Knex | undefined;

export function getDatabase(): Knex {
  if (!connection) {
    const env = loadEnv();
    connection = knex({
      client: 'mysql2',
      connection: { host: env.DB_HOST, port: env.DB_PORT, database: env.DB_NAME, user: env.DB_USER, password: env.DB_PASSWORD, timezone: 'Z' },
      pool: { min: env.DB_POOL_MIN, max: env.DB_POOL_MAX },
    });
  }
  return connection;
}

export async function closeDatabase(): Promise<void> {
  if (connection) await connection.destroy();
  connection = undefined;
}
