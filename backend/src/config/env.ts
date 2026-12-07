import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  FRONTEND_ORIGIN: z.string().default('http://localhost:5173'),
  DB_HOST: z.string().default('localhost'),
  DB_PORT: z.coerce.number().int().positive().default(3306),
  DB_NAME: z.string().default('syncforge'),
  DB_USER: z.string().default('syncforge'),
  DB_PASSWORD: z.string().default('syncforge'),
  DB_POOL_MIN: z.coerce.number().int().nonnegative().default(2),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  SYNC_CRON: z.string().default('*/5 * * * *'),
  SYNC_TIMEZONE: z.string().default('UTC'),
  SYNC_RETRY_DELAYS_MS: z.string().default('1000,2000,4000'),
  SYNC_PAGE_SIZE: z.coerce.number().int().min(1).max(100).default(100),
  /** Deliberate overlap when re-reading an incremental window. */
  SYNC_OVERLAP_MS: z.coerce.number().int().nonnegative().default(300_000),
  /** Clock skew allowance so provider transactions committing late are not cut off. */
  SYNC_SAFETY_LAG_MS: z.coerce.number().int().nonnegative().default(60_000),
  SYNC_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  SYNC_JOB_TIMEOUT_MS: z.coerce.number().int().min(10_000).default(900_000),
  SYNC_WORKER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  SYNC_WORKER_POLL_MS: z.coerce.number().int().min(200).default(1500),
  SYNC_LEASE_MS: z.coerce.number().int().min(10_000).default(120_000),
  WORKER_ID: z.string().optional(),
  HUBSPOT_ACCESS_TOKEN: z.string().optional(),
  HUBSPOT_WEBHOOK_CLIENT_SECRET: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().url().default('http://localhost:3000/auth/google/callback'),
  GOOGLE_REFRESH_TOKEN: z.string().optional(),
  GOOGLE_CALENDAR_ID: z.string().optional(),
  GOOGLE_WEBHOOK_CHANNEL_TOKEN: z.string().optional(),
  GITHUB_TOKEN: z.string().optional(),
  GITHUB_REPOSITORY: z.string().optional(),
  PAYMENTS_WEBHOOK_SECRET: z.string().default('change_me'),
  DEMO_CONTROLS_ENABLED: z.string().default('false').transform((value) => value === 'true'),
  DEMO_CONTROL_KEY: z.string().default('change_me'),
  /** When set, every non-public route requires `x-api-key`. */
  ADMIN_API_KEY: z.string().optional(),
  /** Directory used for one-time credential hand-off files (never logged). */
  APP_SECRETS_DIR: z.string().default('.secrets'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
});

export type AppEnv = z.infer<typeof schema>;

export function createEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  return schema.parse(source);
}

let cached: AppEnv | undefined;

export function loadEnv(): AppEnv {
  cached ??= createEnv();
  return cached;
}

export function resetEnvCacheForTests(): void {
  cached = undefined;
}

const WEAK_SECRETS = new Set(['change_me', 'changeme', 'password', 'secret', 'syncflow', 'syncflow_local', 'test', 'admin']);

/**
 * Production startup guard. A misconfigured deployment must fail loudly at boot rather than run
 * with demo credentials.
 */
export function assertProductionSafety(env: AppEnv): void {
  if (env.NODE_ENV !== 'production') return;
  const problems: string[] = [];
  if (WEAK_SECRETS.has(env.DB_PASSWORD.toLowerCase()) || env.DB_PASSWORD.length < 12) {
    problems.push('DB_PASSWORD must be at least 12 characters and not a default value');
  }
  if (WEAK_SECRETS.has(env.PAYMENTS_WEBHOOK_SECRET.toLowerCase()) || env.PAYMENTS_WEBHOOK_SECRET.length < 16) {
    problems.push('PAYMENTS_WEBHOOK_SECRET must be at least 16 characters and not a default value');
  }
  if (env.DEMO_CONTROLS_ENABLED && (WEAK_SECRETS.has(env.DEMO_CONTROL_KEY.toLowerCase()) || env.DEMO_CONTROL_KEY.length < 16)) {
    problems.push('DEMO_CONTROL_KEY must be at least 16 characters when demo controls are enabled, or disable DEMO_CONTROLS_ENABLED');
  }
  if (env.ADMIN_API_KEY !== undefined && env.ADMIN_API_KEY.length < 16) {
    problems.push('ADMIN_API_KEY must be at least 16 characters');
  }
  if (!env.FRONTEND_ORIGIN.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(env.FRONTEND_ORIGIN)) {
    problems.push('FRONTEND_ORIGIN must be HTTPS in production');
  }
  if (problems.length > 0) {
    throw new Error(`Refusing to start: unsafe production configuration:\n- ${problems.join('\n- ')}`);
  }
}
