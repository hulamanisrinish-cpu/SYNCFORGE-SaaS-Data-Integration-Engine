import type { Knex } from 'knex';
import path from 'node:path';
import { loadEnv } from './src/config/env';

const env = loadEnv();
const shared: Knex.Config = {
  client: 'mysql2',
  connection: {
    host: env.DB_HOST,
    port: env.DB_PORT,
    database: env.DB_NAME,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    timezone: 'Z',
  },
  pool: { min: env.DB_POOL_MIN, max: env.DB_POOL_MAX },
  migrations: { directory: path.resolve(__dirname, 'src/database/migrations'), extension: __filename.endsWith('.ts') ? 'ts' : 'js' },
};

export default { development: shared, test: shared, production: shared };
