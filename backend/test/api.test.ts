import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import request from 'supertest';
import { createApp } from '../src/app';
import { testEnv } from './helpers';

const app = createApp(testEnv());
let server: Server;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

const agent = () => request(server);

test('liveness returns correlation and security headers', async () => {
  const response = await agent().get('/health').set('X-Request-Id', 'syncforge-test');
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'ok');
  assert.equal(response.body.service, 'syncforge-api');
  assert.equal(response.headers['x-request-id'], 'syncforge-test');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['x-powered-by'], undefined);
});

test('invalid request IDs are replaced with a generated UUID', async () => {
  const response = await agent().get('/health').set('X-Request-Id', 'invalid request id');
  assert.equal(response.status, 200);
  assert.match(response.headers['x-request-id'], /^[0-9a-f-]{36}$/);
});

test('validation and not-found errors include request IDs', async () => {
  const invalid = await agent().get('/mock/payments/incremental?cursor=bad');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'VALIDATION_ERROR');
  assert.ok(invalid.body.error.requestId);
  const missing = await agent().get('/does-not-exist');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'NOT_FOUND');
});

test('demo controls are disabled by default in the test environment', async () => {
  const response = await agent().post('/demo/reset-database').set('x-demo-key', 'test_demo_key_1234567890');
  assert.equal(response.status, 404);
  assert.equal(response.body.error.code, 'NOT_FOUND');
});

test('an operator API key protects non-public routes but not probes', async () => {
  const secured = createApp(testEnv({ ADMIN_API_KEY: 'a-strong-admin-api-key' }));
  const securedServer = secured.listen(0, '127.0.0.1');
  await once(securedServer, 'listening');
  try {
    const denied = await request(securedServer).get('/records');
    assert.equal(denied.status, 401);
    assert.equal(denied.body.error.code, 'UNAUTHORIZED');
    const probe = await request(securedServer).get('/health');
    assert.equal(probe.status, 200);
  } finally {
    await new Promise<void>((resolve) => securedServer.close(() => resolve()));
  }
});
