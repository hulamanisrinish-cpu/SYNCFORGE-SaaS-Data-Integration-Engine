import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { google } from 'googleapis';
import type { AppEnv } from '../config/env';
import { HttpError } from '../middleware/errors';

export const GOOGLE_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',
];

export class GoogleOAuthService {
  constructor(private readonly env: AppEnv) {}

  client() {
    const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI } = this.env;
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REDIRECT_URI) {
      throw new HttpError(503, 'GOOGLE_OAUTH_NOT_CONFIGURED', 'Google OAuth client ID, client secret, and redirect URI must be configured');
    }
    return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
  }

  authorization(): { url: string; state: string } {
    const nonce = randomBytes(24).toString('hex');
    const payload = `${Date.now()}.${nonce}`;
    const signature = createHmac('sha256', this.secret()).update(payload).digest('hex');
    const state = `${payload}.${signature}`;
    const url = this.client().generateAuthUrl({ access_type: 'offline', prompt: 'consent', include_granted_scopes: true, scope: GOOGLE_CALENDAR_SCOPES, state });
    return { url, state };
  }

  verifyState(queryState: string, cookieState: string): boolean {
    const query = Buffer.from(queryState); const cookie = Buffer.from(cookieState);
    if (query.length !== cookie.length || !timingSafeEqual(query, cookie)) return false;
    const [timestamp, nonce, signature] = queryState.split('.');
    if (!timestamp || !nonce || !signature || !/^\d+$/.test(timestamp) || Date.now() - Number(timestamp) > 10 * 60_000) return false;
    const expected = createHmac('sha256', this.secret()).update(`${timestamp}.${nonce}`).digest('hex');
    const actual = Buffer.from(signature); const wanted = Buffer.from(expected);
    return actual.length === wanted.length && timingSafeEqual(actual, wanted);
  }

  async exchange(code: string) {
    const oauth = this.client(); const { tokens } = await oauth.getToken(code); oauth.setCredentials(tokens); return tokens;
  }

  private secret(): string {
    if (!this.env.GOOGLE_CLIENT_SECRET) throw new HttpError(503, 'GOOGLE_OAUTH_NOT_CONFIGURED', 'Google OAuth client secret must be configured');
    return this.env.GOOGLE_CLIENT_SECRET;
  }
}
