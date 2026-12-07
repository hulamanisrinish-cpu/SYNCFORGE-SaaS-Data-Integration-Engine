import test from 'node:test';
import assert from 'node:assert/strict';
import { GOOGLE_CALENDAR_SCOPES, GoogleOAuthService } from '../src/services/google-oauth.service';
import { HttpError } from '../src/middleware/errors';
import { testEnv } from './helpers';

test('Google OAuth authorization requests offline Calendar access', () => {
  const service = new GoogleOAuthService({ ...testEnv(), GOOGLE_CLIENT_ID: 'client-id', GOOGLE_CLIENT_SECRET: 'client-secret', GOOGLE_REDIRECT_URI: 'http://localhost:3000/auth/google/callback' });
  const { url, state } = service.authorization();
  const parsed = new URL(url);
  assert.equal(parsed.hostname, 'accounts.google.com');
  assert.equal(parsed.searchParams.get('access_type'), 'offline');
  assert.equal(parsed.searchParams.get('prompt'), 'consent');
  assert.equal(parsed.searchParams.get('include_granted_scopes'), 'true');
  for (const scope of GOOGLE_CALENDAR_SCOPES) assert.match(parsed.searchParams.get('scope') ?? '', new RegExp(scope.replaceAll('.', '\\.')));
  assert.equal(parsed.searchParams.get('state'), state);
  assert.equal(service.verifyState(state, state), true);
  assert.equal(service.verifyState(`${state}x`, state), false);
});

test('Google OAuth refuses to start without client credentials', () => {
  const service = new GoogleOAuthService({ ...testEnv(), GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined });
  assert.throws(() => service.authorization(), (error: unknown) => error instanceof HttpError && error.code === 'GOOGLE_OAUTH_NOT_CONFIGURED');
});
