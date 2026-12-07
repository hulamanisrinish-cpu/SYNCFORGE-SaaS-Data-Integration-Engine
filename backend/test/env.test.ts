import test from 'node:test';
import assert from 'node:assert/strict';
import { assertProductionSafety, createEnv } from '../src/config/env';
import { testEnv } from './helpers';

test('configuration accepts an ephemeral port instead of failing on ambient state', () => {
  const env = createEnv({ NODE_ENV: 'test', PORT: '0' });
  assert.equal(env.PORT, 0);
  const fromHelper = testEnv();
  assert.equal(fromHelper.NODE_ENV, 'test');
  assert.equal(fromHelper.SYNC_WORKER_ENABLED, false);
});

test('production refuses default and weak secrets', () => {
  const unsafe = createEnv({ NODE_ENV: 'production', DB_PASSWORD: 'change_me', PAYMENTS_WEBHOOK_SECRET: 'change_me', DEMO_CONTROLS_ENABLED: 'true', DEMO_CONTROL_KEY: 'change_me' });
  assert.throws(() => assertProductionSafety(unsafe), /unsafe production configuration/);
});

test('production accepts a strong configuration', () => {
  const safe = createEnv({
    NODE_ENV: 'production',
    DB_PASSWORD: 'a-strong-database-password',
    PAYMENTS_WEBHOOK_SECRET: 'a-strong-webhook-secret',
    DEMO_CONTROLS_ENABLED: 'true',
    DEMO_CONTROL_KEY: 'a-strong-demo-control-key',
    FRONTEND_ORIGIN: 'https://app.example.com',
    ADMIN_API_KEY: 'a-strong-admin-api-key',
  });
  assert.doesNotThrow(() => assertProductionSafety(safe));
});

test('production rejects a plaintext frontend origin', () => {
  const env = createEnv({
    NODE_ENV: 'production',
    DB_PASSWORD: 'a-strong-database-password',
    PAYMENTS_WEBHOOK_SECRET: 'a-strong-webhook-secret',
    DEMO_CONTROLS_ENABLED: 'false',
    DEMO_CONTROL_KEY: 'change_me',
    FRONTEND_ORIGIN: 'http://app.example.com',
  });
  assert.throws(() => assertProductionSafety(env), /HTTPS/);
});

test('development does not enforce production secrets', () => {
  assert.doesNotThrow(() => assertProductionSafety(createEnv({ NODE_ENV: 'development' })));
});
