import { createEnv, type AppEnv } from '../src/config/env';

/** Builds validated configuration without reading the ambient process environment. */
export function testEnv(overrides: Record<string, string | undefined> = {}): AppEnv {
  return createEnv({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '3000',
    LOG_LEVEL: 'debug',
    DB_PASSWORD: 'test_password_123456',
    PAYMENTS_WEBHOOK_SECRET: 'test_webhook_secret_123456',
    DEMO_CONTROL_KEY: 'test_demo_key_1234567890',
    DEMO_CONTROLS_ENABLED: 'false',
    SYNC_WORKER_ENABLED: 'false',
    ...overrides,
  });
}
